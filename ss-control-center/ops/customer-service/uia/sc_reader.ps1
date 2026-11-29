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
function SelectPage($docs) {
    # Exactly one Document of the bound window may hold the inbox page. Two are ambiguous.
    $pages = @(
        foreach ($doc in $docs) {
            $nodes.Clear()
            Walk $doc -1 0
            if (@(ScopedClass $nodes[0] 'cases-inbox').Count) { $doc }
        }
    )
    $nodes.Clear()
    if ($pages.Count -gt 1) { Refuse 'page_layout' }
    if ($pages.Count -eq 1) { return $pages[0] }
    $null
}
function AccountIdentity($root) {
    # The Seller Central header sits INSIDE the 'cases-inbox' container, and the open thread
    # repeats the buyer's country ('buyer-lop-text' -> 'United States'), so counting labels
    # outside the page matched nothing (live 2026-11-29). Read the account switcher itself.
    $switcher = One @(Inside $root | Where-Object {
        $_.Type -ceq 'Button' -and (HasClass $_ 'dropdown-account-switcher-header')
    }) 'account_identity'
    $labels = @(TextNodes @(Inside $switcher))
    if (@($labels | Where-Object Name -CEQ 'Salutem Solutions').Count -ne 1 -or
        @($labels | Where-Object Name -CEQ 'United States').Count -ne 1) { Refuse 'account_identity' }
}
function InboxFilter([string]$url) {
    # Amazon adds the selected case ('cc=...') ahead of the filter on load and on row clicks:
    # '?cc=<case>&fi=responseNeeded'. The filter must appear exactly once and be Response needed.
    if ($url -cmatch '\A(?:https://)?sellercentral\.amazon\.com/messaging/inbox\?([^#]*)(?:#.*)?\z') {
        $filters = @($Matches[1] -split '&' | Where-Object { $_ -clike 'fi=*' })
        if ($filters.Count -eq 1 -and $filters[0] -ceq 'fi=responseNeeded') { return $true }
    }
    $false
}
function ReadInbox($page, [string]$url) {
    if (-not (InboxFilter $url)) {
        Refuse 'unexpected_filter'
    }
    $list = @(ScopedClass $page 'case-list-item')
    $cards = @(ScopedClass $page 'kpi-card')
    $metrics = [ordered]@{}
    $labels = [ordered]@{
        attention = 'Cases requiring attention'; responseNeeded = 'Response needed'
        reportedUnresolved = 'Reported unresolved'; resolved = 'Cases resolved'; resolvedToday = 'Cases resolved today'
    }
    foreach ($key in $labels.Keys) {
        # Live layout (2026-11-29): each metric card holds a title and its number in the card body,
        # then footer pairs 'Response needed', <separator>, '5', 'Reported unresolved', <separator>, '0'.
        # The value is the first number after the label inside the same card, with nothing but a
        # short punctuation separator between them. Folder names ('Response Needed') sit outside.
        $readings = @(
            foreach ($card in $cards) {
                $texts = @(TextNodes @(Inside $card))
                for ($i = 0; $i -lt $texts.Count; $i++) {
                    if ($texts[$i].Name -cne $labels[$key]) { continue }
                    for ($j = $i + 1; $j -lt $texts.Count; $j++) {
                        if ($texts[$j].Name -cmatch '\A[0-9]{1,8}\z') { [int]$texts[$j].Name; break }
                        if ($texts[$j].Name -cnotmatch '\A[^\p{L}\p{N}]{1,3}\z') { break }
                    }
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

    # Live class (2026-11-29) is 'case-message-view-messages'; the older 'case-messages' stays accepted.
    $history = One @(@(ScopedClass $page 'case-message-view-messages') + @(ScopedClass $page 'case-messages')) 'thread_history'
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
    $windowRect = $target.Current.BoundingRectangle
    for ($attempt = 0; $attempt -lt 20 -and $null -eq $page; $attempt++) {
        # Search every Document of the bound window in the RAW view (the active cache request
        # sets the view). Chrome 157 hangs the page Document under its Chrome_RenderWidgetHostHWND
        # pane, but that pane is not a control element: a default (control view) FindAll by its
        # class returns nothing, which made the earlier host-by-host search a no-op (probe
        # 2026-11-29: 0 hosts in every state, while this search found the 360-node page at once,
        # with RDP connected and disconnected, on a tab opened seconds before).
        $cacheContext = $cache.Activate()
        try { $docs = @($target.FindAll($scope::Descendants, $document)) }
        finally { $cacheContext.Dispose() }
        $documentElement = SelectPage $docs
        if ($null -ne $documentElement) {
            $nodes.Clear()
            Walk $documentElement -1 0
            $page = One @(ScopedClass $nodes[0] 'cases-inbox') 'page_layout'
        } else {
            # Chrome builds the web-content tree on demand. A read-only hit-test inside the
            # window's content area asks for it (trial 2026-11-29). Nothing is focused or invoked.
            try {
                if (-not $windowRect.IsEmpty -and $windowRect.Width -gt 0 -and $windowRect.Height -gt 0) {
                    [void]$ae::FromPoint([System.Windows.Point]::new(
                        [Math]::Floor($windowRect.X + $windowRect.Width / 2), [Math]::Floor($windowRect.Y + $windowRect.Height * 0.6)))
                }
            } catch { }
            Start-Sleep -Milliseconds 400
        }
    }
    if ($null -eq $page) { Refuse 'seller_document' }
    $documentRect = $nodes[0].Rect
    if ($documentRect.IsEmpty -or $documentRect.Width -lt 1000 -or @(ScopedClass $page 'case-folders-mobile').Count) {
        Refuse 'mobile_layout'
    }
    AccountIdentity $nodes[0]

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
