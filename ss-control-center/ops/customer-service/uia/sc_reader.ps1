# Windows PowerShell 5.1. All UI Automation operations in this file are reads.
param(
    [ValidatePattern('\A[a-f0-9]{32}\z')][string]$RequestId,
    [ValidateSet('inbox', 'thread')][string]$Mode
)
$ErrorActionPreference = 'Stop'
$datePattern = '\A(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{1,2}, [0-9]{4}\z'
Set-StrictMode -Version Latest

function Refuse([string]$code) { throw [InvalidOperationException]::new('SCUIA:' + $code) }
function One($items, [string]$code) {
    if (@($items).Count -ne 1) { Refuse $code }
    $items[0]
}
function HasClass($node, [string]$token) { $token -cin ($node.Class -split '\s+') }
function Walk($el, [int]$parent, [int]$depth) {
    if ($nodes.Count -ge 6000 -or $depth -gt 70) { Refuse 'tree_limit' }
    $c = $el.Cached
    $node = [pscustomobject]@{
        Index = $nodes.Count; End = 0; Parent = $parent; Element = $el
        Type = $c.ControlType.ProgrammaticName.Replace('ControlType.', '')
        Name = $c.Name; Class = $c.ClassName; Off = $c.IsOffscreen; Rect = $c.BoundingRectangle
    }
    $nodes.Add($node)
    foreach ($child in $el.CachedChildren) { Walk $child $node.Index ($depth + 1) }
    $node.End = $nodes.Count
}
function Inside($node) {
    for ($i = $node.Index + 1; $i -lt $node.End; $i++) { $nodes[$i] }
}
function TextNodes($items) { $items | Where-Object { $_.Type -ceq 'Text' -and -not [string]::IsNullOrWhiteSpace($_.Name) } }
function ScopedClass($root, [string]$token) { Inside $root | Where-Object { HasClass $_ $token } }
function ReadAddress($window) {
    $bars = @($window.FindAll($scope::Descendants, $address) | Where-Object {
        if ($_.Current.ControlType -ne $type::Edit -or $_.Current.IsOffscreen) { return $false }
        $ancestor = $_
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        for ($depth = 0; $null -ne $ancestor -and $depth -lt 32; $depth++) {
            if ($ancestor.Current.ControlType -eq $type::Document -or
                $ancestor.Current.ClassName -ceq 'Chrome_RenderWidgetHostHWND') { return $false }
            if ($ancestor.Current.NativeWindowHandle -eq $window.Current.NativeWindowHandle) { return $true }
            $ancestor = $walker.GetParent($ancestor)
        }
        $false
    })
    if ($bars.Count -ne 1) { return '' }
    $pattern = $null
    if (-not $bars[0].TryGetCurrentPattern($value::Pattern, [ref]$pattern)) { return '' }
    [string]$pattern.Current.Value
}
function CenterHitsRow($row) {
    $r = $row.Rect
    if ($row.Off -or $r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { return $false }
    $x = [Math]::Floor($r.X + $r.Width / 2)
    $y = [Math]::Floor($r.Y + $r.Height / 2)
    $point = [System.Windows.Point]::new($x, $y)
    if (-not $documentRect.Contains($point)) { return $false }
    # Read the actual hit target as well as the rectangle. Clipped, covered and virtual rows cannot be clicked.
    $id = $row.Element.GetRuntimeId() -join ','
    try {
        $hit = $ae::FromPoint($point)
        for ($i = 0; $null -ne $hit -and $i -lt 32; $i++) {
            if (($hit.GetRuntimeId() -join ',') -ceq $id) { return $true }
            $hit = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
        }
    } catch { return $false }
    $false
}
function ReadInbox($page, [string]$url) {
    if ($url -cnotmatch '\A(?:https://)?sellercentral\.amazon\.com/messaging/inbox\?fi=responseNeeded(?:[&#]|\z)') {
        Refuse 'unexpected_filter'
    }
    $list = @(ScopedClass $page 'case-list-item')
    $textNodes = @(TextNodes @(Inside $page | Where-Object { $list.Count -eq 0 -or $_.Index -lt $list[0].Index }))
    $metrics = [ordered]@{}
    $labels = [ordered]@{
        attention = 'Cases requiring attention'; responseNeeded = 'Response needed'
        reportedUnresolved = 'Reported unresolved'; resolved = 'Cases resolved'; resolvedToday = 'Cases resolved today'
    }
    foreach ($key in $labels.Keys) {
        # Keep the number in the label's own container. A duplicate folder label without a number is harmless.
        $readings = @(
            foreach ($label in $textNodes | Where-Object Name -CEQ $labels[$key]) {
                for ($parent = $label.Parent; $parent -gt $page.Index; $parent = $nodes[$parent].Parent) {
                    $items = @(TextNodes @(Inside $nodes[$parent]))
                    if ($items.Count -le 1) { continue }
                    $numbers = @($items | Where-Object Name -CMatch '\A[0-9]{1,8}\z')
                    if ($items.Count -eq 2 -and $numbers.Count -eq 1) { [int]$numbers[0].Name }
                    break
                }
            }
        )
        $metrics[$key] = One $readings 'counters'
    }

    $pagination = ReadPagination $page $list
    $rows = @(
        foreach ($row in $list) {
            if ($row.Type -cne 'Hyperlink') { Refuse 'row_layout' }
            $parts = @(TextNodes @(Inside $row))
            $dates = @($parts | Where-Object Name -CMatch $datePattern)
            $date = One $dates 'row_date'
            $sla = @($parts | Where-Object Name -CMatch '\A(?:Over SLA|Due:\s*[0-9]+\s+\S.*)\z')
            if ($sla.Count -ne 1) { Refuse 'row_sla' }
            $badgeIndexes = @($sla | ForEach-Object Index)
            $names = @($parts | Where-Object { $_.Index -ne $date.Index -and $_.Index -notin $badgeIndexes })
            if ($names.Count -ne 2) { Refuse 'row_fields' }
            $r = $row.Rect
            if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { Refuse 'row_geometry' }
            [ordered]@{
                buyer = $names[0].Name; date = $date.Name; preview = $names[1].Name
                overSla = ($sla[0].Name -ceq 'Over SLA')
                active = (HasClass $row 'active'); unread = (HasClass $row 'unread')
                rect = [ordered]@{
                    x = $r.X; y = $r.Y; width = $r.Width; height = $r.Height
                    offscreen = $row.Off; centerHitsRow = (CenterHitsRow $row)
                }
            }
        }
    )
    if ($rows.Count -eq 0) {
        $empty = @(TextNodes @(Inside $page) | Where-Object Name -CMatch '\A(?:No messages|No conversations|All caught up)[.!]?\z')
        if ($empty.Count -ne 1 -or $metrics.responseNeeded -ne 0) { Refuse 'empty_unproven' }
    }
    @{ counters = $metrics; rows = $rows; pagination = $pagination }
}
function ReadPagination($page, $list) {
    $last = $page.Index
    if ($list.Count) { $last = $list[-1].End - 1 }
    $afterRows = @(Inside $page | Where-Object { $_.Index -gt $last })
    $previous = @($afterRows | Where-Object {
        $_.Type -cin @('Hyperlink', 'Button') -and $_.Name -cmatch '\A(?:Previous|Previous page)\z'
    })
    $next = @($afterRows | Where-Object {
        $_.Type -cin @('Hyperlink', 'Button') -and $_.Name -cmatch '\A(?:Next|Next page)\z'
    })
    if ($previous.Count -eq 0 -and $next.Count -eq 0) {
        # The measured single-page layout exposes two unnamed disabled arrows.
        $disabled = @($afterRows | Where-Object { HasClass $_ 'disabled-link' })
        if ($disabled.Count -ne 2) { Refuse 'pagination' }
        $previous = @($disabled[0]); $next = @($disabled[1])
    }
    $prev = One $previous 'pagination'
    $following = One $next 'pagination'
    if ($prev.Index -ge $following.Index) { Refuse 'pagination' }
    $pageNumber = One @(TextNodes @($afterRows | Where-Object {
        $_.Index -ge $prev.End -and $_.Index -lt $following.Index -and $_.Name -cmatch '\A[1-9][0-9]{0,5}\z'
    })) 'pagination'
    @{
        page = [int]$pageNumber.Name
        hasPrevious = -not (HasClass $prev 'disabled-link')
        hasNext = -not (HasClass $following 'disabled-link')
    }
}
function ReadThread($page, [string]$documentText) {
    $buyerNode = One @(ScopedClass $page 'buyer-name') 'thread_buyer'
    $buyer = One @(TextNodes @(Inside $buyerNode)) 'thread_buyer'
    $active = One @(ScopedClass $page 'case-list-item' | Where-Object { HasClass $_ 'active' }) 'thread_buyer'
    $activeText = @(TextNodes @(Inside $active))
    if ($activeText.Count -eq 0 -or $activeText[0].Name -cne $buyer.Name) { Refuse 'thread_buyer' }
    $panel = One @(ScopedClass $page 'case-context' | Where-Object { HasClass $_ 'case-panel' }) 'order_panel'
    $label = One @(TextNodes @(Inside $panel) | Where-Object Name -CEQ 'Order ID') 'order_label'
    $order = One @(Inside $panel | Where-Object {
        $_.Index -gt $label.Index -and $_.Type -ceq 'Hyperlink' -and $_.Name -cmatch '\A[0-9]{3}-[0-9]{7}-[0-9]{7}\z'
    }) 'order_id'

    $history = One @(ScopedClass $page 'case-messages') 'thread_history'
    $components = @(ScopedClass $history 'message-component')
    $bodies = @(ScopedClass $history 'message-body-text')
    if ($components.Count -eq 0 -or $components.Count -ne $bodies.Count) { Refuse 'message_layout' }
    $messages = @(
        foreach ($component in $components) {
            $received = HasClass $component 'received-message-component'
            $sent = HasClass $component 'sent-message-component'
            if ($received -eq $sent) { Refuse 'message_author' }
            $body = One @(ScopedClass $component 'message-body-text') 'message_body'
            $exact = One @(TextNodes @(Inside $body)) 'message_text'
            if (-not $documentText.Contains($exact.Name)) { Refuse 'message_text' }
            $time = One @(TextNodes @(Inside $component | Where-Object {
                ($_.Index -lt $body.Index -or $_.Index -ge $body.End) -and $_.Name -cmatch ($datePattern.TrimEnd('\','z') + ' [0-9]{1,2}:[0-9]{2} (?:AM|PM)\z')
            })) 'message_time'
            @{ author = $(if ($received) { 'buyer' } else { 'seller' }); time = $time.Name; text = $exact.Name }
        }
    )
    $controls = @(Inside $page | Where-Object { $_.Type -cin @('Button', 'Hyperlink', 'RadioButton') })
    @{
        buyer = $buyer.Name; order = $order.Name; messages = $messages
        controls = @{
            writeMessage = @($controls | Where-Object Name -CEQ 'Write Message').Count -gt 0
            templates = @($controls | Where-Object Name -CMatch '\A(?:Reply with (?:a )?template|Use (?:a )?template|Templates?)\z').Count -gt 0
            resolve = @($controls | Where-Object Name -CEQ 'Resolve Case').Count -gt 0
        }
    }
}

$implicitRequest = -not $RequestId -and -not $Mode
try {
    $requestPath = Join-Path $PSScriptRoot 'request.json'
    $request = [IO.File]::ReadAllText($requestPath) | ConvertFrom-Json
    if ($request.id -cnotmatch '\A[a-f0-9]{32}\z' -or $request.mode -cnotin @('inbox', 'thread')) { exit 2 }
    if (-not $implicitRequest -and ($RequestId -cne $request.id -or $Mode -cne $request.mode)) { exit 2 }
    $RequestId = $request.id
    $Mode = $request.mode
    $expiry = [DateTimeOffset]::FromUnixTimeSeconds([long]$request.expires)
    if ($expiry -le [DateTimeOffset]::UtcNow -or $expiry -gt [DateTimeOffset]::UtcNow.AddSeconds(60)) { exit 2 }
} catch { exit 2 }

$result = [ordered]@{ id = $RequestId; mode = $Mode }
try {
    if ((Get-Process -Id $PID).SessionId -eq 0) { Refuse 'noninteractive' }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    $ae = [System.Windows.Automation.AutomationElement]
    $scope = [System.Windows.Automation.TreeScope]
    $type = [System.Windows.Automation.ControlType]
    $value = [System.Windows.Automation.ValuePattern]
    $condition = [System.Windows.Automation.PropertyCondition]
    $chrome = $condition::new($ae::ClassNameProperty, 'Chrome_WidgetWin_1')
    $address = $condition::new($ae::NameProperty, 'Address and search bar')
    $renderer = $condition::new($ae::ClassNameProperty, 'Chrome_RenderWidgetHostHWND')
    $document = $condition::new($ae::ControlTypeProperty, $type::Document)
    $windowMatches = @(
        foreach ($window in $ae::RootElement.FindAll($scope::Children, $chrome)) {
            $url = ReadAddress $window
            if ($url -cmatch '\A(?:https://)?sellercentral\.amazon\.com/messaging/inbox(?:[/?#]|\z)') {
                @{ window = $window; url = $url }
            }
        }
    )
    $match = One $windowMatches 'messaging_window'
    $target = $match.window
    $cache = [System.Windows.Automation.CacheRequest]::new()
    $cache.TreeScope = $scope::Subtree
    $cache.TreeFilter = [System.Windows.Automation.Automation]::RawViewCondition
    foreach ($property in @($ae::NameProperty, $ae::ControlTypeProperty, $ae::ClassNameProperty,
                           $ae::IsOffscreenProperty, $ae::BoundingRectangleProperty)) { $cache.Add($property) }
    $nodes = [Collections.Generic.List[object]]::new()
    $page = $null
    for ($attempt = 0; $attempt -lt 30 -and $null -eq $page; $attempt++) {
        $renderers = @($target.FindAll($scope::Descendants, $renderer) | Where-Object {
            -not $_.Current.IsOffscreen -and $_.Current.NativeWindowHandle -ne 0
        })
        foreach ($hostWindow in $renderers) {
            $root = $ae::FromHandle([IntPtr]$hostWindow.Current.NativeWindowHandle)
            if ($null -eq $root) { continue }
            $cacheContext = $cache.Activate()
            try { $docs = $root.FindAll($scope::Children, $document) }
            finally { $cacheContext.Dispose() }
            foreach ($doc in $docs) {
                $nodes.Clear()
                Walk $doc -1 0
                $inboxes = @(ScopedClass $nodes[0] 'cases-inbox')
                if ($inboxes.Count -eq 0) { continue }
                $page = One $inboxes 'page_layout'
                $documentElement = $doc
                break
            }
            if ($null -ne $page) { break }
        }
        if ($null -eq $page) {
            # Chrome builds a page's accessibility tree on demand: a freshly opened tab exposes only
            # the browser shell until a client asks about the web content. A hit-test into the
            # renderer is such a request (trial 2026-11-29; first live run refused 'seller_document'
            # on a new tab). Read-only: nothing is focused, invoked or changed.
            foreach ($hostWindow in $renderers) {
                try {
                    $r = $hostWindow.Current.BoundingRectangle
                    if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
                        [void]$ae::FromPoint([System.Windows.Point]::new(
                            [Math]::Floor($r.X + $r.Width / 2), [Math]::Floor($r.Y + $r.Height / 2)))
                    }
                } catch { }
            }
            Start-Sleep -Milliseconds 400
        }
    }
    if ($null -eq $page) { Refuse 'seller_document' }
    $documentRect = $nodes[0].Rect
    if ($documentRect.IsEmpty -or $documentRect.Width -lt 1000 -or @(ScopedClass $page 'case-folders-mobile').Count) {
        Refuse 'mobile_layout'
    }
    $branding = @(TextNodes @($nodes | Where-Object { $_.Index -lt $page.Index -or $_.Index -ge $page.End }))
    if (@($branding | Where-Object Name -CEQ 'Salutem Solutions').Count -ne 1 -or
        @($branding | Where-Object Name -CEQ 'United States').Count -ne 1) { Refuse 'account_identity' }

    if ($Mode -ceq 'inbox') {
        $result.data = ReadInbox $page $match.url
    } else {
        $textPattern = $null
        if (-not $documentElement.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$textPattern)) {
            Refuse 'document_text'
        }
        $result.data = ReadThread $page ($textPattern.DocumentRange.GetText(-1))
    }
    if ((ReadAddress $target) -cne $match.url) { Refuse 'address_changed' }
} catch {
    $result.Remove('data')
    # Keep failures deterministic. Exceptions from providers may contain page text.
    $result.error = if ($_.Exception.Message -cmatch '\ASCUIA:([a-z_]+)\z') { $Matches[1] } else { 'uia_provider' }
}
$out = Join-Path $PSScriptRoot ("result-$RequestId.json")
$tmp = "$out.tmp"
try {
    if ([DateTimeOffset]::UtcNow -ge $expiry -or -not [IO.File]::Exists($requestPath)) { exit 3 }
    [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $result -Depth 10 -Compress), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmp, $out)
    if (-not [IO.File]::Exists($requestPath)) { [IO.File]::Delete($out) }
} finally { [IO.File]::Delete($tmp) }
