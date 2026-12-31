param(
    [Parameter(Mandatory=$true)][ValidateSet('Extract','Apply','CreateMock','CreateDocument')][string]$Mode,
    [string]$Source,
    [string]$SourceText,
    [string]$Destination,
    [string]$OutputJson,
    [string]$EditsJson
)

$ErrorActionPreference = 'Stop'

function Get-SlideData {
    param([string]$InputFile)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($InputFile)
    try {
        $slides = @()
        foreach ($entry in $archive.Entries) {
            if ($entry.FullName -notmatch '^ppt/slides/slide(\d+)\.xml$') { continue }
            $number = [int]$Matches[1]
            $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
            try { [xml]$xml = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $namespaces = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
            $namespaces.AddNamespace('p', 'http://schemas.openxmlformats.org/presentationml/2006/main')
            $namespaces.AddNamespace('a', 'http://schemas.openxmlformats.org/drawingml/2006/main')
            $shapes = @()
            foreach ($shape in $xml.SelectNodes('//p:sp', $namespaces)) {
                $idNode = $shape.SelectSingleNode('p:nvSpPr/p:cNvPr', $namespaces)
                if (-not $idNode) { continue }
                $runs = @($shape.SelectNodes('.//a:t', $namespaces) | ForEach-Object { $_.InnerText })
                $fillNode = $shape.SelectSingleNode('p:spPr/a:solidFill/a:srgbClr', $namespaces)
                $shapes += [pscustomobject]@{
                    id = [int]$idNode.id
                    name = [string]$idNode.name
                    text = ($runs -join '')
                    fillColor = if ($fillNode) { '#' + [string]$fillNode.val } else { '' }
                }
            }
            $slides += [pscustomobject]@{ number = $number; shapes = $shapes }
        }
        return @($slides | Sort-Object number)
    } finally { $archive.Dispose() }
}

if ($Mode -eq 'Extract') {
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw 'Source does not exist.' }
    if ([System.IO.Path]::GetExtension($Source).ToLowerInvariant() -eq '.docx') {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($Source)
        try {
            $entry = $archive.GetEntry('word/document.xml')
            if (-not $entry) { throw 'DOCX document.xml was not found.' }
            $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
            try { [xml]$xml = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $namespaces = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
            $namespaces.AddNamespace('w', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main')
            $paragraphs = @()
            foreach ($paragraph in $xml.SelectNodes('//w:body//w:p', $namespaces)) {
                $runs = @($paragraph.SelectNodes('.//w:t', $namespaces) | ForEach-Object { $_.InnerText })
                if ($runs.Count -gt 0) { $paragraphs += ($runs -join '') }
            }
            $result = [pscustomobject]@{ paragraphs = $paragraphs }
        } finally { $archive.Dispose() }
    } else {
        $result = [pscustomobject]@{ slides = @(Get-SlideData $Source) }
    }
    $json = $result | ConvertTo-Json -Depth 10 -Compress
    [System.IO.File]::WriteAllText($OutputJson, $json, [System.Text.UTF8Encoding]::new($false))
    exit 0
}

if ($Mode -eq 'CreateDocument') {
    if (-not (Test-Path -LiteralPath $SourceText -PathType Leaf)) { throw 'Source text does not exist.' }
    if (Test-Path -LiteralPath $Destination) { throw 'Destination already exists.' }
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    function Add-DocxEntry {
        param($Archive, [string]$Name, [string]$Content)
        $entry = $Archive.CreateEntry($Name)
        $stream = $entry.Open()
        $writer = [System.IO.StreamWriter]::new($stream, [System.Text.UTF8Encoding]::new($false))
        try { $writer.Write($Content) } finally { $writer.Dispose() }
    }

    $paragraphs = [System.Collections.Generic.List[string]]::new()
    $lines = [System.IO.File]::ReadAllText($SourceText, [System.Text.Encoding]::UTF8) -split "`r?`n"
    foreach ($line in $lines) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $style = 'Normal'
        $plain = $line
        if ($line -match '^(#{1,3})\s+(.+)$') {
            $style = 'Heading' + $Matches[1].Length
            $plain = $Matches[2]
        } elseif ($line -match '^\s*[-*]\s+(.+)$') {
            $plain = [char]0x2022 + ' ' + $Matches[1]
        }
        $plain = $plain -replace '\*\*|__|`', ''
        $escaped = [System.Security.SecurityElement]::Escape($plain)
        $paragraphs.Add("<w:p><w:pPr><w:pStyle w:val=`"$style`"/></w:pPr><w:r><w:t xml:space=`"preserve`">$escaped</w:t></w:r></w:p>")
    }
    if ($paragraphs.Count -eq 0) { throw 'Document text is empty.' }
    $body = $paragraphs -join ''
    $documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        $body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417"/></w:sectPr></w:body></w:document>'
    $stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Malgun Gothic" w:eastAsia="Malgun Gothic"/><w:sz w:val="22"/></w:rPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="320" w:after="160"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="244A66"/></w:rPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="260" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="27"/><w:color w:val="3E6980"/></w:rPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style></w:styles>'
    $typesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
    $rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    $docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
    $archive = [System.IO.Compression.ZipFile]::Open($Destination, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        Add-DocxEntry $archive '[Content_Types].xml' $typesXml
        Add-DocxEntry $archive '_rels/.rels' $rootRels
        Add-DocxEntry $archive 'word/document.xml' $documentXml
        Add-DocxEntry $archive 'word/_rels/document.xml.rels' $docRels
        Add-DocxEntry $archive 'word/styles.xml' $stylesXml
    } finally { $archive.Dispose() }
    exit 0
}

if ($Mode -eq 'CreateMock') {
    if (Test-Path -LiteralPath $Destination) { throw 'Destination already exists.' }
    $app = $null
    $presentation = $null
    try {
        $app = New-Object -ComObject PowerPoint.Application
        $presentation = $app.Presentations.Add()
        $slide1 = $presentation.Slides.Add(1, 12)
        $title1 = $slide1.Shapes.AddTextbox(1, 50, 60, 620, 75)
        $title1.TextFrame.TextRange.Text = 'Mock PK analysis workflow'
        $body1 = $slide1.Shapes.AddTextbox(1, 55, 160, 610, 200)
        $body1.TextFrame.TextRange.Text = 'Population -> parameter derivation -> QC -> review'
        $slide2 = $presentation.Slides.Add(2, 12)
        $title2 = $slide2.Shapes.AddTextbox(1, 50, 60, 620, 75)
        $title2.TextFrame.TextRange.Text = 'Mock study rules'
        $body2 = $slide2.Shapes.AddTextbox(1, 55, 160, 610, 200)
        $body2.TextFrame.TextRange.Text = 'Confirm rules against the approved analysis plan.'
        $presentation.SaveAs($Destination)
    } finally {
        try { if ($presentation) { $presentation.Close() | Out-Null } } catch { }
        try { if ($app) { $app.Quit() | Out-Null } } catch { }
    }
    exit 0
}

if ($Mode -eq 'Apply') {
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw 'Source does not exist.' }
    if (Test-Path -LiteralPath $Destination) { throw 'Destination already exists.' }
    $edits = @(Get-Content -LiteralPath $EditsJson -Raw -Encoding UTF8 | ConvertFrom-Json)
    if ($edits.Count -eq 0) {
        Copy-Item -LiteralPath $Source -Destination $Destination -ErrorAction Stop
        exit 0
    }
    $app = $null
    $presentation = $null
    try {
        $app = New-Object -ComObject PowerPoint.Application
        $presentation = $app.Presentations.Open($Source, $true, $false, $false)
        foreach ($edit in $edits) {
            $slideNumber = [int]$edit.slide
            if ($slideNumber -lt 1 -or $slideNumber -gt $presentation.Slides.Count) { throw 'Invalid slide number.' }
            $slide = $presentation.Slides.Item($slideNumber)
            $shape = $null
            foreach ($candidate in $slide.Shapes) {
                if ([int]$candidate.Id -eq [int]$edit.shapeId) { $shape = $candidate; break }
            }
            if (-not $shape) { throw 'Shape was not found.' }
            if ($shape.HasTextFrame -eq 0 -or $shape.TextFrame.HasText -eq 0) { throw 'Shape has no text.' }
            $oldText = ([string]$shape.TextFrame.TextRange.Text) -replace "`r`n?", "`n"
            $expected = ([string]$edit.oldText) -replace "`r`n?", "`n"
            if ($oldText -ne $expected) { throw 'Original shape text does not match.' }
            $shape.TextFrame.TextRange.Text = [string]$edit.newText
            if (-not [string]::IsNullOrWhiteSpace([string]$edit.fillColor)) {
                $hex = [string]$edit.fillColor
                if ($hex -notmatch '^#[0-9A-Fa-f]{6}$') { throw 'Invalid fill color.' }
                $red = [Convert]::ToInt32($hex.Substring(1,2),16)
                $green = [Convert]::ToInt32($hex.Substring(3,2),16)
                $blue = [Convert]::ToInt32($hex.Substring(5,2),16)
                $shape.Fill.Visible = -1
                $shape.Fill.ForeColor.RGB = $red + ($green -shl 8) + ($blue -shl 16)
            }
        }
        $presentation.SaveCopyAs($Destination)
    } finally {
        try { if ($presentation) { $presentation.Close() | Out-Null } } catch { }
        try { if ($app) { $app.Quit() | Out-Null } } catch { }
    }
    exit 0
}
