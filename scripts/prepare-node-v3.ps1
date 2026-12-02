$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$launchArguments = $args

function Find-InstalledNode {
    foreach ($command in (Get-Command node.exe -All -CommandType Application -ErrorAction SilentlyContinue)) {
        try {
            $version = & $command.Source --version 2>$null
            if ($LASTEXITCODE -eq 0 -and $version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24) {
                return $command.Source
            }
        } catch {
            continue
        }
    }
}

function Get-LocalNode([string] $repository) {
    $architecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    $version = '24.11.1'
    switch ($architecture) {
        'X64' {
            $distribution = "node-v$version-win-x64"
            $digest = '5355ae6d7c49eddcfde7d34ac3486820600a831bf81dc3bdca5c8db6a9bb0e76'
        }
        'ARM64' {
            $distribution = "node-v$version-win-arm64"
            $digest = 'ce9ee4e547ebdff355beb48e309b166c24df6be0291c9eaf103ce15f3de9e5b4'
        }
        default { throw 'Install Node.js 24 or newer for this architecture.' }
    }

    $runtime = Join-Path $repository '.runtime-v3'
    $null = [IO.Directory]::CreateDirectory($runtime)
    $directory = Get-Item -LiteralPath $runtime -Force
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The local Node.js runtime directory must be inside the project.'
    }
    $target = Join-Path $directory.FullName $distribution
    $node = Join-Path $target 'node.exe'
    if (Test-Path -LiteralPath $node -PathType Leaf) { return $node }

    $staging = Join-Path $directory.FullName ('node-download.' + [Guid]::NewGuid().ToString('N'))
    $stage = [IO.Directory]::CreateDirectory($staging).FullName
    $runtimePrefix = $directory.FullName + [IO.Path]::DirectorySeparatorChar
    if (!$stage.StartsWith($runtimePrefix, [StringComparison]::OrdinalIgnoreCase) -or
        !$target.StartsWith($runtimePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Invalid local Node.js installation path.'
    }
    try {
        $archive = Join-Path $stage "$distribution.zip"
        $uri = "https://nodejs.org/dist/v$version/$distribution.zip"
        [Console]::Error.WriteLine("[V3] Downloading Node.js $version...")
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $uri -UseBasicParsing -TimeoutSec 120 -OutFile $archive
        $hasher = [Security.Cryptography.SHA256]::Create()
        $file = [IO.File]::OpenRead($archive)
        try { $actual = [BitConverter]::ToString($hasher.ComputeHash($file)).Replace('-', '') }
        finally {
            $file.Dispose()
            $hasher.Dispose()
        }
        if ($actual -ne $digest) {
            throw 'Node.js download failed SHA-256 verification.'
        }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
        $extracted = Join-Path $stage $distribution
        try {
            [IO.Directory]::Move($extracted, $target)
        } catch [IO.IOException] {
            # A second launcher can finish installing this same build first.
            if (!(Test-Path -LiteralPath $node -PathType Leaf)) { throw }
        }
        return $node
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

try {
    $root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
    Set-Location -LiteralPath $root
    $node = Find-InstalledNode
    if (!$node) { $node = Get-LocalNode $root }
    $env:Path = [IO.Path]::GetDirectoryName($node) + [IO.Path]::PathSeparator + $env:Path
    & $node (Join-Path $root 'scripts/start-v3.cjs') @launchArguments
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine('[V3] ' + $_.Exception.Message)
    exit 1
}
