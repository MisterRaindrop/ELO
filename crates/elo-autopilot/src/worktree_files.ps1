[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = $env:ELO_AP_SOURCE
$target = $env:ELO_AP_TARGET
$relative = $env:ELO_AP_RELATIVE
switch ($env:ELO_AP_ACTION) {
    'root' { [IO.Directory]::CreateDirectory($source).FullName }
    'exists' { if (Get-Item -LiteralPath $source -Force -ErrorAction SilentlyContinue) { 'yes' } }
    'reserve' {
        try { New-Item -ItemType Directory -Path $source -ErrorAction Stop | Out-Null }
        catch {
            if (-not (Get-Item -LiteralPath $source -Force -ErrorAction SilentlyContinue)) { throw }
            'conflict'
        }
    }
    'workdir' {
        $dir = $source
        $segments = @('') + $(if ($relative) { $relative.Split('/') })
        foreach ($segment in $segments) {
            if ($segment) { $dir = Join-Path $dir $segment }
            $item = Get-Item -LiteralPath $dir -Force
            if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Worktree working directory must be a regular directory'
            }
        }
    }
    'remove-reserved' {
        $item = Get-Item -LiteralPath $source -Force -ErrorAction SilentlyContinue
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Worktree path is a reparse point' }
        if ($item) { Remove-Item -LiteralPath $source -Recurse -Force }
    }
    { $_ -in 'link','copy' } {
        $src = Join-Path $source $relative
        if (-not (Get-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue)) { return }
        $dst = $target
        $parts = $relative.Split('/')
        foreach ($part in $parts) {
            $parent = Get-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue
            if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Worktree destination has a reparse point' }
            if (-not $parent) { [IO.Directory]::CreateDirectory($dst) | Out-Null }
            $dst = Join-Path $dst $part
        }
        if (Get-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue) { return }
        if ($env:ELO_AP_ACTION -eq 'link') {
            New-Item -ItemType SymbolicLink -Path $dst -Target ([IO.Path]::GetFullPath($src)) | Out-Null
        } else {
            Copy-Item -LiteralPath $src -Destination $dst -Recurse
        }
        'yes'
    }
    default { throw 'Unknown worktree filesystem action' }
}
