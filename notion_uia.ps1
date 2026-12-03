param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('read', 'append')]
    [string]$Action,

    [string]$NoteTitle = '监听与对话',
    [string]$TextFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Helper {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    public static void ForceForeground(IntPtr hWnd) {
        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, 9); // SW_RESTORE
            System.Threading.Thread.Sleep(250);
        }
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
    }

    public static void LeftClick(int x, int y) {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(60);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }
}
"@

function Get-ElementText {
    param($el)
    $tp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
        return $tp.DocumentRange.GetText(-1)
    }
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        return $vp.Current.Value
    }
    return $el.Current.Name
}

function Find-NotionPage {
    $notionProcs = (Get-Process -Name 'Notion' -ErrorAction SilentlyContinue).Id
    if (-not $notionProcs) {
        return @{ found = $false; reason = 'notion_not_running' }
    }

    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $trueCond = [System.Windows.Automation.Condition]::TrueCondition
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $trueCond)

    $docCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Document
    )

    $notionWin = $null
    $foundAnyDoc = $false
    $targetDoc = $null
    $lastDocName = ''

    foreach ($w in $wins) {
        if ($notionProcs -contains $w.Current.ProcessId -and $w.Current.ClassName -eq 'Chrome_WidgetWin_1') {
            $notionWin = $w
            $docs = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docCond)
            if ($docs.Count -eq 0) { continue }
            $foundAnyDoc = $true
            foreach ($d in $docs) {
                $dName = ($d.Current.Name).Trim()
                if ($dName) { $lastDocName = $dName }
                if ($dName -eq $NoteTitle -or $dName -like "*$NoteTitle*") {
                    $targetDoc = $d
                    break
                }
            }
            if (-not $targetDoc -and $docs.Count -gt 0) {
                $targetDoc = $docs[0]
            }
            if ($targetDoc) { break }
        }
    }

    if (-not $notionWin) {
        return @{ found = $false; reason = 'notion_window_not_found' }
    }
    if (-not $foundAnyDoc -or -not $targetDoc) {
        return @{ found = $false; reason = 'no_document_accessibility' }
    }

    $winName = ($notionWin.Current.Name).Trim()
    $docName = ($targetDoc.Current.Name).Trim()
    if (-not $docName) { $docName = $winName }

    # Prefer extracting from notion-page-content / main region to avoid sidebar noise
    $pageContent = $null
    $editTarget = $null
    $text = ''

    $allEls = $targetDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCond)
    foreach ($el in $allEls) {
        $cls = $el.Current.ClassName
        if ($cls -match 'notion-page-content') {
            $pageContent = $el
            break
        }
    }

    if ($pageContent) {
        $editTarget = $pageContent
        $tp = $null
        if ($pageContent.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            $text = $tp.DocumentRange.GetText(-1)
        } else {
            # Collect leaf text/edit nodes inside notion-page-content (avoid Edit+child Text duplication)
            $parts = New-Object System.Collections.Generic.List[string]
            $subEls = $pageContent.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCond)
            $lastAdded = ''
            foreach ($sub in $subEls) {
                $ct = $sub.Current.ControlType.ProgrammaticName
                if ($ct -eq 'ControlType.Text' -or $ct -eq 'ControlType.Edit') {
                    $t = (Get-ElementText -el $sub)
                    if ($t -and $t -ne $lastAdded) {
                        $parts.Add($t)
                        $lastAdded = $t
                    }
                }
            }
            $text = ($parts -join "`n")
        }
    } else {
        # Fallback: extract full document TextPattern and slice after the page title
        $editTarget = $targetDoc
        $tp = $null
        if ($targetDoc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            $fullText = $tp.DocumentRange.GetText(-1)
            # In Notion full document text, the page heading appears after the sidebar;
            # use the last occurrence of NoteTitle on its own line if present.
            $idx = $fullText.LastIndexOf("`n$NoteTitle")
            if ($idx -ge 0) {
                $text = $fullText.Substring($idx + 1)
            } else {
                $text = $fullText
            }
        }
    }

    # Find last editable block inside pageContent for reliable clicking
    $lastBlock = $null
    if ($pageContent) {
        $editCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Edit
        )
        $edits = $pageContent.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
        if ($edits.Count -gt 0) {
            $lastBlock = $edits[$edits.Count - 1]
        }
    }

    return @{
        found       = $true
        docName     = $docName
        winName     = $winName
        text        = $text
        window      = $notionWin
        editor      = $editTarget
        lastBlock   = $lastBlock
    }
}

$info = Find-NotionPage

if ($Action -eq 'read') {
    $out = @{
        found   = [bool]$info.found
        reason  = $info.reason
        docName = $info.docName
        winName = $info.winName
        text    = $info.text
    }
    Write-Output ($out | ConvertTo-Json -Compress -Depth 3)
    exit 0
}

if ($Action -eq 'append') {
    if (-not $info.found) {
        Write-Output (@{ ok = $false; reason = $info.reason } | ConvertTo-Json -Compress)
        exit 1
    }

    $titleMatch = ($info.docName -eq $NoteTitle) -or ($info.docName -like "*$NoteTitle*") -or ($info.winName -like "*$NoteTitle*")
    if (-not $titleMatch) {
        Write-Output (@{ ok = $false; reason = "wrong_note_open:$($info.docName)" } | ConvertTo-Json -Compress)
        exit 1
    }

    if (-not (Test-Path $TextFile)) {
        Write-Output (@{ ok = $false; reason = 'text_file_not_found' } | ConvertTo-Json -Compress)
        exit 1
    }

    $content = [System.IO.File]::ReadAllText($TextFile, [System.Text.UTF8Encoding]::new($false))
    $beforeLen = ($info.text -replace "[\uFEFF\uFFFC]", '').Length

    $prevClip = $null
    try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $prevClip = [System.Windows.Forms.Clipboard]::GetText()
        }
    } catch {}

    try {
        $hwnd = [IntPtr]$info.window.Current.NativeWindowHandle
        if ($hwnd -ne [IntPtr]::Zero) {
            [Win32Helper]::ForceForeground($hwnd)
            Start-Sleep -Milliseconds 300
        }

        # Click the last editable block (or center of the editor pane) to place caret inside Notion
        $clicked = $false
        if ($info.lastBlock) {
            $r = $info.lastBlock.Current.BoundingRectangle
            if ($r.Width -gt 20 -and $r.Height -gt 10) {
                $cx = [int]($r.Left + [Math]::Min(120, $r.Width / 2))
                $cy = [int]($r.Top + $r.Height / 2)
                [Win32Helper]::LeftClick($cx, $cy)
                $clicked = $true
                Start-Sleep -Milliseconds 180
            }
        }
        if (-not $clicked) {
            $rect = $info.editor.Current.BoundingRectangle
            if ($rect.Width -gt 80 -and $rect.Height -gt 80) {
                # Click in the middle-right area (safely past Notion's left sidebar)
                $cx = [int]($rect.Left + [Math]::Max(320, $rect.Width * 0.55))
                if ($cx -ge ($rect.Right - 40)) { $cx = [int]($rect.Left + $rect.Width / 2) }
                $cy = [int]($rect.Top + [Math]::Min(260, $rect.Height * 0.45))
                [Win32Helper]::LeftClick($cx, $cy)
                Start-Sleep -Milliseconds 200
            } else {
                $info.editor.SetFocus()
                Start-Sleep -Milliseconds 200
            }
        }

        # Move to end of current/last block and insert new line
        [System.Windows.Forms.SendKeys]::SendWait('^{END}')
        Start-Sleep -Milliseconds 120
        [System.Windows.Forms.SendKeys]::SendWait('{END}')
        Start-Sleep -Milliseconds 100
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        Start-Sleep -Milliseconds 150

        # Paste formatted reply via clipboard
        [System.Windows.Forms.Clipboard]::SetText($content)
        Start-Sleep -Milliseconds 120
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds 450
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        Start-Sleep -Milliseconds 200

        $afterInfo = Find-NotionPage
        $afterLen = if ($afterInfo.found) { ($afterInfo.text -replace "[\uFEFF\uFFFC]", '').Length } else { $beforeLen }

        if ($afterLen -gt $beforeLen) {
            Write-Output (@{ ok = $true; addedChars = ($afterLen - $beforeLen) } | ConvertTo-Json -Compress)
        } else {
            Write-Output (@{ ok = $false; reason = 'paste_not_reflected_in_editor'; beforeLen = $beforeLen; afterLen = $afterLen } | ConvertTo-Json -Compress)
            exit 1
        }
    } finally {
        try {
            if ($null -ne $prevClip) {
                [System.Windows.Forms.Clipboard]::SetText($prevClip)
            }
        } catch {}
    }
    exit 0
}
