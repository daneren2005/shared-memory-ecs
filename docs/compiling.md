# Compiling the save tools for a game

For a Windows x64 game, ship the scriptc release builds of `pack-save.exe` and `unpack-save.exe`. Together they measured **1.65 MB**. Each executable runs independently and includes the save codec. Players can run it without installing Node, npm, scriptc, or Zig.

## Build the Windows x64 executables

Run these PowerShell commands from the root of this repository. The tested toolchain was Node 24.21.0, scriptc 0.5.2, and Zig 0.16.0. If `scriptc` and `zig` are already on your PATH, skip the setup block.

The following setup uses npm and Python with pip to install the pinned build tools in a temporary directory. The PATH change lasts for the current PowerShell session.

```powershell
$tools = Join-Path $env:TEMP 'ecs-save-tools-0.5.2'
npm.cmd install --prefix $tools --no-audit --no-fund scriptc@0.5.2
python -m pip install --target "$tools\zig-tool" ziglang==0.16.0
$env:Path = "$tools\node_modules\.bin;$tools\zig-tool\ziglang;$env:Path"
scriptc.cmd --version
zig version
```

Build the two entry points with the default release settings. The output directory below is also the directory to copy into the game distribution.

```powershell
$out = New-Item -ItemType Directory -Force (Join-Path $PWD 'save-tools')
scriptc build scripts/pack-save.ts -o "$out\pack-save.exe"
scriptc build scripts/unpack-save.ts -o "$out\unpack-save.exe"
Get-ChildItem "$out\*.exe" | Select-Object Name, Length
```

The verified repository builds measured **851,968 bytes** for pack and **801,280 bytes** for unpack. Both also compiled with `--tier static-only`. That flag produced the same machine code as the default on both entry points. The `--strict` flag enables compiler diagnostics. The default release build is the one used for the shipping instructions above.

## Verify a build before shipping

Choose a packed save from the game being delivered. This example compares both executables against the repository's Node commands, including the exact on-disk formatting. All four outputs go into a fresh temporary directory. Both tools overwrite their input when called without `--out`.

```powershell
$save = (Resolve-Path '.\your-game-save.json').Path
$check = New-Item -ItemType Directory (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))

node scripts/unpack-save.ts $save --out "$check\node-expanded.json"
if ($LASTEXITCODE) { throw 'Node unpack failed' }
& "$out\unpack-save.exe" $save --out "$check\expanded.json"
if ($LASTEXITCODE) { throw 'Native unpack failed' }

node scripts/pack-save.ts "$check\node-expanded.json" --out "$check\node-packed.json"
if ($LASTEXITCODE) { throw 'Node pack failed' }
& "$out\pack-save.exe" "$check\expanded.json" --out "$check\packed.json"
if ($LASTEXITCODE) { throw 'Native pack failed' }

foreach ($name in 'expanded', 'packed') {
    $expected = (Get-FileHash "$check\node-$name.json").Hash
    $actual = (Get-FileHash "$check\$name.json").Hash
    if ($actual -ne $expected) { throw "$name output differs from Node" }
}
```

## Size and speed on Oakenshaw

Measured on Windows x64 with an AMD Ryzen 7 5800X and the 6,363,346-byte Oakenshaw save. Unpack expanded 23,246 packed strings among 88,861 entities. Pack read the resulting 10,720,255-byte expanded file. Every timed output matched its Node reference byte for byte.

The following side-by-side compiler experiment used the pre-merge scriptc-compatible sources. Each pair is **pack / unpack**. Sizes are decimal MB. Times are medians of seven shuffled, fresh-process runs after warm-up. Startup is launch through the no-argument usage message and exit. Total time includes startup, reading, conversion, formatting, writing, and exit.

| Build | Size (MB) | Startup (ms) | Total (ms) |
| --- | ---: | ---: | ---: |
| Node 24.21.0, scripts | 93.58 shared runtime | 126 / 121 | 709 / 584 |
| scriptc 0.5.2, release | 0.855 / 0.819 | 33 / 27 | 826 / 949 |
| scriptc, release with `--strict` | 0.855 / 0.819 | 30 / 28 | 859 / 862 |
| scriptc, `--optimization speed` | 0.895 / 0.857 | 29 / 26 | 965 / 875 |
| Bun 1.4.5, embedded runtime | 115.38 / 115.37 | 46 / 43 | 548 / 531 |
| Bun canary, native AOT | 74.98 / 74.96 | 35 / 36 | 510 / 503 |
| Bun canary, native AOT with `--trim` | 47.07 / 47.05 | 44 / 47 | 609 / 498 |

Two later benchmark sessions using copies of the merged sources measured **732 / 827 ms** and **684 / 742 ms** for scriptc release. Timing varied across sessions. A temporary single-pass conversion improved pack by 2–5% and gave inconsistent unpack results. The build commands above use the repository implementation.

For comparison, the alternate Bun builds used `bun build --compile` on stable and `bun build --compile --aot` on canary `1.4.6-canary.1+fdefac451`, with the same entry points and `--outfile` for the output path. Adding `--trim` produced the smaller AOT binaries in the table.
