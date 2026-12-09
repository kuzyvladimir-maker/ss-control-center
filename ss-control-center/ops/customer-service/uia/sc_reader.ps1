# Windows PowerShell 5.1. Reads plus a scoped ScrollItemPattern view adjustment.
param(
    [ValidatePattern('\A[a-f0-9]{32}\z')][string]$RequestId,
    [ValidateSet('inbox', 'thread', 'reply-inbox', 'reply', 'composer', 'tab', 'run-inbox')][string]$Mode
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
function CenterHitsRow($row, [bool]$strict = $false, $trace = $null, $at = $null) {
    $r = $row.Rect
    if (($null -eq $at -and $row.Off) -or $r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) {
        if ($null -ne $trace) { $trace.Add('offscreen') }
        return $false
    }
    $x = [Math]::Floor($r.X + $r.Width / 2)
    $y = [Math]::Floor($r.Y + $r.Height / 2)
    $point = if ($null -eq $at) { [System.Windows.Point]::new($x, $y) } else { $at }
    if (-not $documentRect.Contains($point)) {
        if ($null -ne $trace) { $trace.Add('outside_document') }
        return $false
    }
    # Read the actual hit target as well as the rectangle. Clipped, covered and virtual rows cannot be clicked.
    $id = $row.Element.GetRuntimeId() -join ','
    try {
        $hit = $ae::FromPoint($point)
        for ($i = 0; $null -ne $hit -and $i -lt 32; $i++) {
            if (($hit.GetRuntimeId() -join ',') -ceq $id) { return $true }
            if ($null -ne $trace) {
                $detail = $hit.Current.ControlType.ProgrammaticName + ':' + $hit.Current.ClassName
                $trace.Add($detail)
            }
            if ($strict -and $hit.Current.ControlType -in @($type::Button, $type::Hyperlink, $type::Edit,
                    $type::CheckBox, $type::ComboBox, $type::MenuItem, $type::RadioButton)) { return $false }
            $hit = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetParent($hit)
        }
    } catch {
        if ($null -ne $trace) { $trace.Add('hit_provider_error') }
        return $false
    }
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
function ReadInbox($page, [string]$url, [bool]$strictHit = $false) {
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
                        $rawCounter = $texts[$j].Name.Trim()
                        if ($key -ceq 'resolvedToday' -and $rawCounter -cmatch '\A\+?[0-9]{1,8}\z') { [int]$rawCounter.TrimStart('+'); break }
                        if ($rawCounter -cmatch '\A[0-9]{1,8}\z') { [int]$rawCounter; break }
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
                    offscreen = $row.Off; centerHitsRow = (CenterHitsRow $row $strictHit)
                }
            }
        }
    )
    if ($rows.Count -eq 0) {
        $empty = @(TextNodes @(Inside $page) | Where-Object {
            -not $_.Off -and $_.Name -cmatch '\A(?:No messages(?: require a response)?|No conversations|All caught up)[.!]?\z'
        })
        # Chrome exposes Amazon's one empty-state label as both a Text node and its inline child.
        if ($empty.Count -eq 2 -and $empty[0].Name -ceq 'No messages require a response.' -and
            $empty[1].Parent -eq $empty[0].Index -and $empty[1].Name -ceq $empty[0].Name) {
            $containers = @(ScopedClass $page 'no-messages-container' | Where-Object Type -CEQ 'Group')
            if ($containers.Count -eq 1 -and (HasClass $nodes[$containers[0].Parent] 'case-message-panel') -and
                $containers[0].Index -lt $empty[0].Index -and $empty[1].Index -lt $containers[0].End) {
                $empty = @($empty[0])
            }
        }
        if ($empty.Count -ne 1 -or $metrics.responseNeeded -ne 0 -or @(ScopedClass $page 'message-body-text').Count) {
            Refuse 'empty_unproven'
        }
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
function LayoutText([string]$text) {
    # Chrome can use nonbreaking spaces, discretionary hyphens and line breaks when it reflows.
    ([regex]::Replace($text.Replace([string][char]0x00AD, ''), '\s+', ' ')).Trim()
}
$wrappedHyphenRegex = '(?<=\p{L})[-\u2010][ \t]*(?:\r\n|[\n\r\u2028])[ \t]*(?=\p{L})'
function WithoutWrappedHyphens([string]$text) {
    # At the end of a displayed line Chrome may paint a hyphen inside a word.
    # Keep ordinary in-line hyphens, minus signs and every digit intact.
    [regex]::Replace($text, $wrappedHyphenRegex, '')
}
function ReadVisualLines($bodyRange) {
    # Chrome's TextPattern.GetText(-1) can emit a visual CSS line-wrap hyphen without
    # a newline ("re-ceived" across lines N and N+1). Walking TextUnit.Line preserves
    # exact visual line boundaries so WithoutWrappedHyphens removes only line-end hyphens.
    $lines = [Collections.Generic.List[string]]::new()
    try {
        $textUnit = [System.Windows.Automation.Text.TextUnit]::Line
        $endpoint = [System.Windows.Automation.Text.TextPatternRangeEndpoint]
        $cursor = $bodyRange.Clone()
        $cursor.MoveEndpointByRange($endpoint::End, $cursor, $endpoint::Start)
        for ($guard = 0; $guard -lt 500; $guard++) {
            if ($cursor.CompareEndpoints($endpoint::Start, $bodyRange, $endpoint::End) -ge 0) { break }
            $line = $cursor.Clone()
            $line.ExpandToEnclosingUnit($textUnit)
            if ($line.CompareEndpoints($endpoint::Start, $bodyRange, $endpoint::Start) -lt 0) {
                $line.MoveEndpointByRange($endpoint::Start, $bodyRange, $endpoint::Start)
            }
            if ($line.CompareEndpoints($endpoint::End, $bodyRange, $endpoint::End) -gt 0) {
                $line.MoveEndpointByRange($endpoint::End, $bodyRange, $endpoint::End)
            }
            $lines.Add([string]$line.GetText(-1))
            if ($line.CompareEndpoints($endpoint::End, $bodyRange, $endpoint::End) -ge 0) { break }
            $next = $cursor.Clone()
            $moved = $next.Move($textUnit, 1)
            if ($moved -le 0 -or $next.CompareEndpoints($endpoint::Start, $cursor, $endpoint::Start) -le 0) { break }
            $cursor = $next
        }
    } catch { return $null }
    if ($lines.Count -le 1) { return $null }
    $lines -join "`r`n"
}
function ReadBodyText($body, [string]$documentText, $documentPattern) {
    $leaves = @(TextNodes @(Inside $body))
    if ($leaves.Count -eq 1 -and $documentText.Contains($leaves[0].Name)) { return $leaves[0].Name }
    if ($leaves.Count -eq 0 -or $null -eq $documentPattern) { Refuse 'message_text' }
    # Read the range of THIS message body. A second occurrence in another panel cannot prove it.
    try {
        $bodyRange = $documentPattern.RangeFromChild($body.Element)
        $range = [string]$bodyRange.GetText(-1)
    } catch { Refuse 'message_text' }
    $visualRange = ReadVisualLines $bodyRange
    # Chrome's RangeFromChild clamps the range length to the DOM text length even after
    # inserting N visual CSS line-wrap hyphens, truncating the last N characters of the body.
    # When visual line walking proves exactly N line-end hyphens, extend End by N characters.
    if ($null -ne $visualRange) {
        $wrapCount = [regex]::Matches($visualRange, $wrappedHyphenRegex).Count
        if ($wrapCount -gt 0 -and $wrapCount -le 30) {
            try {
                $ext = $bodyRange.Clone()
                $endpoint = [System.Windows.Automation.Text.TextPatternRangeEndpoint]
                $charUnit = [System.Windows.Automation.Text.TextUnit]::Character
                [void]$ext.MoveEndpointByUnit($endpoint::End, $charUnit, $wrapCount)
                $extVisual = ReadVisualLines $ext
                if ($null -ne $extVisual) { $visualRange = $extVisual }
            } catch { }
        }
    }
    $rendered = LayoutText $range
    $unwrappedRange = WithoutWrappedHyphens $range
    $unwrapped = LayoutText $unwrappedRange
    $unwrappedVisual = if ($null -ne $visualRange) { LayoutText (WithoutWrappedHyphens $visualRange) } else { $null }
    if (-not $rendered) { Refuse 'message_text' }
    # The accessibility provider may split the same text into adjacent leaves on a line wrap
    # or across inline/block elements (paragraphs, links, hyphenated line wraps).
    $chunks = @($leaves | ForEach-Object { $_.Name })
    $lineJoined = WithoutWrappedHyphens ($chunks -join "`n")
    foreach ($candidate in @(($chunks -join ' '), ($chunks -join ''), $lineJoined)) {
        $normal = LayoutText $candidate
        if ($normal -ceq $rendered -or $normal -ceq $unwrapped -or ($null -ne $unwrappedVisual -and $normal -ceq $unwrappedVisual)) {
            return $candidate
        }
    }
    # Mixed inline + paragraph leaves (e.g. "Hello," + "order 123" + ".") can differ only in
    # whitespace boundaries while every visible character and in-line hyphen matches exactly.
    $leavesCompact = [regex]::Replace((LayoutText $lineJoined), '\s+', '')
    foreach ($ref in @($unwrapped, $unwrappedVisual)) {
        if ($null -eq $ref) { continue }
        $refCompact = [regex]::Replace($ref, '\s+', '')
        if ($refCompact -and $refCompact -ceq $leavesCompact) {
            $best = if ($ref -ceq $unwrappedVisual -and $null -ne $visualRange) { WithoutWrappedHyphens $visualRange } else { $unwrappedRange }
            return $best.Replace([string][char]0x00AD, '').Trim()
        }
    }
    Refuse 'message_text'
}
function ReadThread($page, [string]$documentText, [string]$readMode = 'thread', $documentPattern = $null) {
    $buyerNode = One @(ScopedClass $page 'buyer-name') 'thread_buyer'
    $buyer = One @(TextNodes @(Inside $buyerNode)) 'thread_buyer'
    $active = One @(ScopedClass $page 'case-list-item' | Where-Object { HasClass $_ 'active' }) 'thread_buyer'
    $activeText = @(TextNodes @(Inside $active))
    if ($activeText.Count -eq 0 -or $activeText[0].Name -cne $buyer.Name) { Refuse 'thread_buyer' }
    $panels = @(ScopedClass $page 'case-context' | Where-Object { HasClass $_ 'case-panel' })
    if ($readMode -cnotin @('reply', 'composer')) {
        # The collector's thread read always requires the order proof.
        $panel = One $panels 'order_panel'
        $orderName = (OrderLink $panel).Name
    }

    # Live class (2026-11-29) is 'case-message-view-messages'; the older 'case-messages' stays accepted.
    $history = One @(@(ScopedClass $page 'case-message-view-messages') + @(ScopedClass $page 'case-messages')) 'thread_history'
    if ($readMode -cin @('reply', 'composer')) {
        $identity = OrderIdentity $page $panels $history
        $panel = $identity.panel
        $orderName = $identity.order
    }
    $components = @(ScopedClass $history 'message-component')
    $bodies = @(ScopedClass $history 'message-body-text')
    if ($components.Count -eq 0 -or $components.Count -ne $bodies.Count) { Refuse 'message_layout' }
    $messages = @(
        foreach ($component in $components) {
            $received = HasClass $component 'received-message-component'
            $sent = HasClass $component 'sent-message-component'
            if ($received -eq $sent) { Refuse 'message_author' }
            $body = One @(ScopedClass $component 'message-body-text') 'message_body'
            $bodyText = ReadBodyText $body $documentText $documentPattern
            $time = One @(TextNodes @(Inside $component | Where-Object {
                ($_.Index -lt $body.Index -or $_.Index -ge $body.End) -and $_.Name -cmatch ($datePattern.TrimEnd('\','z') + ' [0-9]{1,2}:[0-9]{2} (?:AM|PM)\z')
            })) 'message_time'
            @{ author = $(if ($received) { 'buyer' } else { 'seller' }); time = $time.Name; text = $bodyText }
        }
    )
    $controls = @(Inside $page | Where-Object { $_.Type -cin @('Button', 'Hyperlink', 'RadioButton') })
    $thread = @{
        buyer = $buyer.Name; order = $orderName; messages = $messages
        controls = @{
            writeMessage = @($controls | Where-Object Name -CEQ 'Write Message').Count -gt 0
            templates = @($controls | Where-Object Name -CMatch '\A(?:Reply with (?:a )?template|Use (?:a )?template|Templates?)\z').Count -gt 0
            resolve = @($controls | Where-Object Name -CEQ 'Resolve Case').Count -gt 0
        }
    }
    if ($readMode -cin @('reply', 'composer')) {
        $thread.reply = ReadReply $page $history $buyerNode $active $panel $readMode
    }
    $thread
}

function OrderLink($panel) {
    $label = One @(TextNodes @(Inside $panel) | Where-Object Name -CEQ 'Order ID') 'order_label'
    One @(Inside $panel | Where-Object {
        $_.Index -gt $label.Index -and $_.Type -ceq 'Hyperlink' -and $_.Name -cmatch '\A[0-9]{3}-[0-9]{7}-[0-9]{7}\z'
    }) 'order_id'
}

function OrderIdentity($page, $panels, $history) {
    # A sender read either proves exactly one order exactly as before, or proves that the case shows
    # no order identity at all: no 'Order ID' label and no order-shaped name anywhere on the page
    # outside the buyer's own messages and the case list rows. Anything in between is refused.
    if ($panels.Count -gt 1) { Refuse 'order_panel' }
    $rows = @(ScopedClass $page 'case-list-item')
    $outside = @(Inside $page | Where-Object {
        $n = $_
        -not ($n.Index -ge $history.Index -and $n.Index -lt $history.End) -and
        @($rows | Where-Object { $n.Index -ge $_.Index -and $n.Index -lt $_.End }).Count -eq 0
    })
    $labels = @($outside | Where-Object { $_.Name -ceq 'Order ID' })
    if ($labels.Count -eq 0) {
        $orderPattern = '[0-9]{3}-[0-9]{7}-[0-9]{7}'
        foreach ($node in @($outside | Where-Object { $_.Name -cmatch $orderPattern })) {
            # Chrome repeats other cases' row titles in the accessible name of their list.
            # Only disregard that exact group, and only for numbers proved in its own rows.
            if ($node.Type -cne 'Group' -or -not (HasClass $node 'case-list-items') -or
                $node.Parent -lt 0 -or -not (HasClass $nodes[$node.Parent] 'case-list-view')) { Refuse 'order_label' }
            $rowNumbers = [Collections.Generic.HashSet[string]]::new()
            foreach ($row in @($rows | Where-Object { $_.Index -gt $node.Index -and $_.End -le $node.End })) {
                foreach ($leaf in @(TextNodes @(Inside $row))) {
                    foreach ($number in [regex]::Matches($leaf.Name, $orderPattern)) { $null = $rowNumbers.Add($number.Value) }
                }
            }
            foreach ($number in [regex]::Matches($node.Name, $orderPattern)) {
                if (-not $rowNumbers.Contains($number.Value)) { Refuse 'order_label' }
            }
        }
        $panel = $null
        if ($panels.Count -eq 1) { $panel = $panels[0] }
        return @{ panel = $panel; order = $null }
    }
    $panel = One $panels 'order_panel'
    @{ panel = $panel; order = (OrderLink $panel).Name }
}

function DescribeControl($node) {
    $current = $node.Element.Current
    $r = $current.BoundingRectangle
    $node.Rect = $r
    $node.Off = $current.IsOffscreen -or $r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0
    if ($r.IsEmpty) {
        $r = [System.Windows.Rect]::new(0, 0, 0, 0)
        $node.Off = $true
    }
    $trace = [Collections.Generic.List[string]]::new()
    $centerHit = CenterHitsRow $node $true $trace
    $description = @{
        type = $node.Type; name = $node.Name; class = $node.Class
        patterns = @($node.Element.GetSupportedPatterns() | ForEach-Object ProgrammaticName)
        enabled = $current.IsEnabled; focused = $current.HasKeyboardFocus; hitTrace = @($trace.ToArray())
        rect = @{
            x = $r.X; y = $r.Y; width = $r.Width; height = $r.Height
            offscreen = $node.Off; centerHitsRow = $centerHit
        }
    }
    if (-not $centerHit -and -not $node.Off -and $current.IsEnabled) {
        $visible = VisiblePoint $node
        if ($null -ne $visible) { $description.hitPoint = $visible }
    }
    $description
}

function VisiblePoint($node) {
    $r = $node.Rect
    if ($r.IsEmpty) { return $null }
    $left = [Math]::Max(0, [Math]::Max($r.Left, $documentRect.Left))
    $top = [Math]::Max(0, [Math]::Max($r.Top, $documentRect.Top))
    $right = [Math]::Min(1366, [Math]::Min($r.Right, $documentRect.Right))
    $bottom = [Math]::Min(768, [Math]::Min($r.Bottom, $documentRect.Bottom))
    if ($right - $left -lt 3 -or $bottom - $top -lt 3) { return $null }
    foreach ($y in @(0.5, 0.25, 0.75)) {
        foreach ($x in @(0.5, 0.25, 0.75)) {
            $p = [System.Windows.Point]::new([Math]::Floor($left + ($right - $left) * $x),
                                            [Math]::Floor($top + ($bottom - $top) * $y))
            if (CenterHitsRow $node $true $null $p) {
                return @{ x = [int]$p.X; y = [int]$p.Y }
            }
        }
    }
    return $null
}

function ReadReply($page, $history, $buyer, $activeRow, $orderPanel, $readMode) {
    if (-not (InboxFilter $match.url)) { Refuse 'unexpected_filter' }
    $case = @($match.url.Split('?')[-1].Split('&') | Where-Object { $_ -cmatch '\Acc=[A-Za-z0-9%_.:-]{1,200}\z' })
    if ($case.Count -ne 1) { Refuse 'thread_route' }

    # Walk out from the message history until the same subtree contains both its buyer
    # header and the requested controls. The boundary may never absorb the inbox or order panel.
    $pageNodes = @(Inside $page)
    $processing = @($pageNodes | Where-Object Name -Match '\A\s*Processing Response(?:\s*\.{1,3}|\u2026)?\s*\z').Count -gt 0
    $reply = @{
        caseKey = $case[0]; processing = $processing; wheelPoint = $null
        write = $null; field = $null; send = $null; value = $null; close = $null; scope = $null; scrolled = $false
    }
    $wheel = VisiblePoint $history
    if ($null -ne $wheel) { $reply.wheelPoint = $wheel }
    if ($readMode -ceq 'reply') {
        $write = @($pageNodes | Where-Object { $_.Type -cin @('Button', 'Hyperlink') -and $_.Name -ceq 'Write Message' })
        if ($write.Count -eq 0) { return $reply } # A sent thread may have no Write Message control.
        $wanted = @(One $write 'write_control')
    } else {
        $composer = One @(ScopedClass $page 'case-message-view-composer' | Where-Object Type -CEQ 'Group') 'composer_scope'
        $sendWrapper = One @(ScopedClass $composer 'send-message-button') 'send_control'
        $send = One @(Inside $sendWrapper | Where-Object { $_.Type -ceq 'Button' -and $_.Name -ceq 'Send' }) 'send_control'
        $wanted = @($composer, $send)
    }
    $container = $null
    for ($i = $history.Parent; $i -gt $page.Index; $i = $nodes[$i].Parent) {
        $node = $nodes[$i]
        if (($activeRow.Index -gt $i -and $activeRow.Index -lt $node.End) -or
            ($null -ne $orderPanel -and $orderPanel.Index -gt $i -and $orderPanel.Index -lt $node.End)) { break }
        if ($buyer.Index -le $i -or $buyer.Index -ge $node.End) { continue }
        if (@($wanted | Where-Object { $_.Index -le $i -or $_.Index -ge $node.End }).Count) { continue }
        $container = $node
        break
    }
    if ($null -eq $container) { Refuse 'thread_control_scope' }
    if ($readMode -ceq 'reply') {
        $reply.write = DescribeControl $wanted[0]
        $scrollTargets['write'] = $wanted[0]
    } else {
        # Amazon exposes either a nested editor or a textarea directly below the
        # composer. The editable template selector belongs to a separate subtree.
        $edit = One @(ScopedClass $composer 'fake-kat-textarea' | Where-Object Type -CEQ 'Edit') 'reply_field'
        $editors = @(ScopedClass $composer 'editor' | Where-Object Type -CEQ 'Group')
        if ($editors.Count) {
            $editor = One $editors 'reply_field'
            if ($edit.Index -le $editor.Index -or $edit.Index -ge $editor.End -or
                -not (HasClass $edit 'editor-textarea')) { Refuse 'reply_field' }
        } else {
            if ($edit.Parent -ne $composer.Index -or $edit.Class.Trim() -cne 'undefined fake-kat-textarea') {
                Refuse 'reply_field'
            }
            $editor = $composer
        }
        $pattern = $null
        if (-not $edit.Element.TryGetCurrentPattern($value::Pattern, [ref]$pattern) -or $pattern.Current.IsReadOnly) {
            Refuse 'reply_field'
        }
        $reply.field = DescribeControl $edit
        $reply.send = DescribeControl $send
        $reply.value = [string]$pattern.Current.Value
        $reply.scope = @{
            type = $container.Type; class = $container.Class; historyClass = $history.Class
            composerClass = $composer.Class; editorClass = $editor.Class; sendWrapperClass = $sendWrapper.Class
            dismissWrapperClass = ''
        }
        $scrollTargets['field'] = $edit
        $scrollTargets['send'] = $send
        $dismiss = @(Inside $composer | Where-Object {
            $_.Type -ceq 'Button' -and $_.Name -cin @('Close', 'Cancel', 'Close message', 'Cancel message')
        })
        if ($dismiss.Count -eq 1) {
            $reply.close = DescribeControl $dismiss[0]
        } elseif ($dismiss.Count -eq 0) {
            $backGroups = @(ScopedClass $composer 'case-message-composer-back-to-experience-selection')
            if ($backGroups.Count -eq 1) {
                $back = @(Inside $backGroups[0] | Where-Object { $_.Type -ceq 'Button' -and (HasClass $_ 'button') })
                if ($back.Count -eq 1) {
                    $reply.close = DescribeControl $back[0]
                    $reply.scope.dismissWrapperClass = $backGroups[0].Class
                }
            }
        }
    }
    $reply
}

function BuildRunControl([string]$controlType, [string]$name, [string]$className, [bool]$focused, $rect) {
    @{
        type = $controlType; name = $name; class = $className; patterns = @()
        enabled = $true; focused = $focused; hitTrace = @()
        rect = @{
            x = $rect[0]; y = $rect[1]; width = $rect[2]; height = $rect[3]
            offscreen = $false; centerHitsRow = $true
        }
    }
}

function EvaluateRunSurface([string]$windowName, [string]$windowClass, [string]$processName,
                            [int]$editCount, $editText, $editRect, $okRect, [bool]$editFocused = $false) {
    if ($windowName -cne 'Run' -or $windowClass -cne '#32770' -or $processName -ine 'explorer') {
        Refuse 'run_window'
    }
    if ($editCount -ne 1 -or $null -eq $editText) { Refuse 'run_edit' }
    $expected = 'chrome --profile-directory=Default https://sellercentral.amazon.com/messaging/inbox?fi=responseNeeded'
    if ($editText -cne $expected) {
        if ($null -eq $editRect) { Refuse 'run_edit' }
        return @{
            ready = $false
            open = $null
            edit = (BuildRunControl 'Edit' 'Open:' 'Edit' $editFocused $editRect)
        }
    }
    if ($null -eq $okRect) { Refuse 'run_button' }
    @{
        ready = $true
        open = (BuildRunControl 'Button' 'OK' 'Button' $false $okRect)
        edit = $null
    }
}

function ReadRunInbox {
    $hwnd = [SSCC.Native]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero -or -not [SSCC.RunDialog]::DialogActive($hwnd)) { Refuse 'run_window' }
    $focused = $ae::FocusedElement
    if ($null -eq $focused) { Refuse 'run_focus' }
    $run = $focused
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    for ($depth = 0; $null -ne $run -and $depth -lt 16; $depth++) {
        if ($run.Current.NativeWindowHandle -eq $hwnd.ToInt64()) { break }
        $run = $walker.GetParent($run)
    }
    if ($null -eq $run -or $run.Current.NativeWindowHandle -ne $hwnd.ToInt64()) { Refuse 'run_window' }
    $proc = Get-Process -Id $run.Current.ProcessId -ErrorAction SilentlyContinue
    if ($null -eq $proc) { Refuse 'run_window' }

    # Explorer's native combo box does not expose a ValuePattern in this session.
    # Read its exact Unicode value through WM_GETTEXT. This never writes to the dialog.
    $editCount = 0
    $edit = [SSCC.RunDialog]::UniqueEdit($hwnd, [ref]$editCount)
    $editText = if ($edit -ne [IntPtr]::Zero) { [SSCC.RunDialog]::ReadText($edit) } else { $null }
    $editRect = if ($edit -ne [IntPtr]::Zero) { [SSCC.RunDialog]::HitRectangle($edit) } else { $null }
    $okRect = [SSCC.RunDialog]::OkRectangle($hwnd)
    $editFocused = $false
    if ($edit -ne [IntPtr]::Zero) {
        try { $editFocused = [bool]($focused.Current.NativeWindowHandle -eq $edit.ToInt64()) } catch { }
    }
    $data = EvaluateRunSurface $run.Current.Name $run.Current.ClassName $proc.ProcessName $editCount $editText $editRect $okRect $editFocused
    if ([SSCC.Native]::GetForegroundWindow() -ne $hwnd) { Refuse 'run_window' }
    $data
}

$implicitRequest = -not $RequestId -and -not $Mode
try {
    $requestPath = Join-Path $PSScriptRoot 'request.json'
    $request = [IO.File]::ReadAllText($requestPath) | ConvertFrom-Json
    if ($request.id -cnotmatch '\A[a-f0-9]{32}\z' -or $request.mode -cnotin @('inbox', 'thread', 'reply-inbox', 'reply', 'composer', 'tab', 'run-inbox')) { exit 2 }
    if (-not $implicitRequest -and ($RequestId -cne $request.id -or $Mode -cne $request.mode)) { exit 2 }
    $scroll = if ($request.PSObject.Properties['scroll']) { $request.scroll } else { $null }
    if ($null -ne $scroll -and -not (
        ($request.mode -ceq 'reply' -and $scroll.control -ceq 'write') -or
        ($request.mode -ceq 'composer' -and $scroll.control -cin @('field', 'send'))
    )) { exit 2 }
    $RequestId = $request.id
    $Mode = $request.mode
    $expiry = [DateTimeOffset]::FromUnixTimeSeconds([long]$request.expires)
    if ($expiry -le [DateTimeOffset]::UtcNow -or $expiry -gt [DateTimeOffset]::UtcNow.AddSeconds(60)) { exit 2 }
} catch { exit 2 }

$scrollTargets = @{}
$result = [ordered]@{ id = $RequestId; mode = $Mode }
try {
    if ((Get-Process -Id $PID).SessionId -eq 0) { Refuse 'noninteractive' }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    $ae = [System.Windows.Automation.AutomationElement]
    $scope = [System.Windows.Automation.TreeScope]
    $type = [System.Windows.Automation.ControlType]
    $value = [System.Windows.Automation.ValuePattern]
    $condition = [System.Windows.Automation.PropertyCondition]
    if ($Mode -cin @('reply-inbox', 'reply', 'composer', 'tab', 'run-inbox')) {
        Add-Type -Namespace SSCC -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
'@
    }
    if ($Mode -ceq 'run-inbox') {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace SSCC {
    public static class RunDialog {
        [StructLayout(LayoutKind.Sequential)]
        private struct Rect { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Point { public int X, Y; }

        private delegate bool EnumChild(IntPtr window, IntPtr data);
        [DllImport("user32.dll")]
        private static extern bool EnumChildWindows(IntPtr window, EnumChild callback, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr window, StringBuilder name, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr capacity,
            StringBuilder text, uint flags, uint timeout, out UIntPtr result);
        [DllImport("user32.dll")]
        private static extern IntPtr GetDlgItem(IntPtr window, int id);
        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr window, out Rect rect);
        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(Point point);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        private static extern bool IsWindowEnabled(IntPtr window);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowLong(IntPtr window, int index);

        private static string ClassOf(IntPtr window) {
            var text = new StringBuilder(64);
            GetClassName(window, text, text.Capacity);
            return text.ToString();
        }

        public static bool DialogActive(IntPtr dialog) {
            return dialog != IntPtr.Zero && IsWindowVisible(dialog) && IsWindowEnabled(dialog);
        }

        public static string ReadText(IntPtr window) {
            if (window == IntPtr.Zero) return null;
            var text = new StringBuilder(4098);
            UIntPtr size;
            // WM_GETTEXT, SMTO_ABORTIFHUNG. No message is sent for setting input or focus.
            if (SendMessageTimeout(window, 0x000D, (IntPtr)text.Capacity, text, 2, 1000, out size) == IntPtr.Zero)
                return null;
            return size.ToUInt64() < (ulong)(text.Capacity - 1) ? text.ToString() : null;
        }

        public static IntPtr UniqueEdit(IntPtr dialog, out int count) {
            count = 0;
            if (!DialogActive(dialog)) return IntPtr.Zero;
            var edits = new List<IntPtr>();
            bool unexpected = false;
            EnumChildWindows(dialog, delegate(IntPtr child, IntPtr ignored) {
                if (!IsWindowVisible(child)) return true;
                string cls = ClassOf(child);
                if (cls == "Edit") edits.Add(child);
                else if (cls.IndexOf("Edit", StringComparison.OrdinalIgnoreCase) >= 0) unexpected = true;
                return true;
            }, IntPtr.Zero);
            if (unexpected) {
                count = edits.Count + 2;
                return IntPtr.Zero;
            }
            count = edits.Count;
            if (count != 1 || !IsWindowEnabled(edits[0]) || (GetWindowLong(edits[0], -16) & 0x0800) != 0)
                return IntPtr.Zero;
            return edits[0];
        }

        public static int[] HitRectangle(IntPtr control) {
            Rect rect;
            if (control == IntPtr.Zero || !IsWindowVisible(control) || !IsWindowEnabled(control) ||
                !GetWindowRect(control, out rect)) return null;
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) return null;
            var center = new Point { X = rect.Left + width / 2, Y = rect.Top + height / 2 };
            if (center.X < 0 || center.X >= 1366 || center.Y < 0 || center.Y >= 768) return null;
            if (WindowFromPoint(center) != control) return null;
            return new int[] { rect.Left, rect.Top, width, height };
        }

        public static int[] OkRectangle(IntPtr dialog) {
            IntPtr button = GetDlgItem(dialog, 1); // IDOK
            if (button == IntPtr.Zero || ClassOf(button) != "Button" || ReadText(button) != "OK") return null;
            return HitRectangle(button);
        }
    }
}
'@
        $result.data = ReadRunInbox
    } else {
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
        if ($Mode -cne 'tab') {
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

            if ($Mode -cin @('inbox', 'reply-inbox')) {
                $result.data = ReadInbox $page $match.url ($Mode -ceq 'reply-inbox')
            } else {
                $textPattern = $null
                if (-not $documentElement.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$textPattern)) {
                    Refuse 'document_text'
                }
                $result.data = ReadThread $page ($textPattern.DocumentRange.GetText(-1)) $Mode $textPattern
            }
        } else {
            $result.data = @{}
        }
        if ($Mode -cin @('reply-inbox', 'reply', 'composer', 'tab')) {
            $tabType = $condition::new($ae::ControlTypeProperty, $type::TabItem)
            $selectedProperty = [System.Windows.Automation.AutomationProperty]::LookupById(30079)
            $targetHandle = $target.Current.NativeWindowHandle
            $selected = @(
                foreach ($tab in $target.FindAll($scope::Descendants, $tabType)) {
                    if ($tab.GetCurrentPropertyValue($selectedProperty) -ne $true) { continue }
                    $parent = $tab
                    $isChromeTab = $false
                    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
                    for ($i = 0; $null -ne $parent -and $i -lt 32; $i++) {
                        if ($parent.Current.ControlType -eq $type::Document -or
                            $parent.Current.ClassName -ceq 'Chrome_RenderWidgetHostHWND') { break }
                        if ($parent.Current.NativeWindowHandle -eq $targetHandle) {
                            $isChromeTab = $true
                            break
                        }
                        $parent = $walker.GetParent($parent)
                    }
                    if ($isChromeTab -and $tab.GetCurrentPropertyValue($selectedProperty) -eq $true) { $tab }
                }
            )
            $tab = One $selected 'tab_identity'
            $result.data.tabKey = $tab.GetRuntimeId() -join ','
            if ($Mode -cne 'tab') { $result.data.documentKey = $documentElement.GetRuntimeId() -join ',' }
            $result.data.foreground = [SSCC.Native]::GetForegroundWindow().ToInt64() -eq $target.Current.NativeWindowHandle
        }
        if ((ReadAddress $target) -cne $match.url) { Refuse 'address_changed' }
        if ($null -ne $scroll) {
            $data = $result.data
            if (-not $data.foreground -or $data.buyer -cne $scroll.buyer -or $data.order -cne $scroll.order -or
                $data.tabKey -cne $scroll.tabKey -or $data.documentKey -cne $scroll.documentKey -or
                $data.reply.caseKey -cne $scroll.caseKey -or $data.reply.processing -or
                -not $scrollTargets.ContainsKey($scroll.control) -or [DateTimeOffset]::UtcNow -ge $expiry) {
                Refuse 'scroll_scope'
            }
            $pattern = $null
            $element = $scrollTargets[$scroll.control].Element
            if ($element.Current.IsEnabled -and
                $element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$pattern)) {
                try {
                    $pattern.ScrollIntoView()
                    $data.reply.scrolled = $true
                } catch [InvalidOperationException] { }
            }
        }
    }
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
