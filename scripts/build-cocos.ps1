# Build the Cocos Creator 3.8.8 demo (web-mobile) with the Creator CLI; output is served by the gateway at /cocos/
$ErrorActionPreference = "Stop"
$creator = if ($env:COCOS_CREATOR) { $env:COCOS_CREATOR } else { 'C:\ProgramData\cocos\editors\Creator\3.8.8\CocosCreator.exe' }
$project = (Resolve-Path (Join-Path $PSScriptRoot '..\cocos-demo')).Path
$p = Start-Process -FilePath $creator -ArgumentList '--project', $project, '--build', '"platform=web-mobile;debug=false;md5Cache=false;sourceMaps=false"' -Wait -PassThru
if ($p.ExitCode -ne 36 -and $p.ExitCode -ne 0) { throw "Cocos build failed (exit $($p.ExitCode))" }
"Cocos build OK (exit $($p.ExitCode)) -> $project\build\web-mobile  (http://localhost:8088/cocos/)"
