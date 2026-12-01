# Isolated Compose smoke test. Requires PowerShell 7 and the built local image.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$project = 'responses-smoke-' + [guid]::NewGuid().ToString('N')
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$oldPort = $env:PROXY_PORT
$env:PROXY_PORT = $port
$base = "http://127.0.0.1:$port"
$password = [guid]::NewGuid().ToString('N')
function Wait-Ready {
    for ($i=0;$i -lt 40;$i++) {
        try { if ((Invoke-RestMethod "$base/healthz").ok) {return} } catch {}
        Start-Sleep -Milliseconds 500
    }
    throw 'Health check timed out'
}
function Admin-Post($route,$body) {
    Invoke-RestMethod "$base/admin/api/$route" -WebSession $session -Method Post -ContentType application/json -Body ($body | ConvertTo-Json)
}
Push-Location (Join-Path $PSScriptRoot '..')
try {
    docker compose -p $project up --no-build -d
    Wait-Ready
    if (!(Invoke-RestMethod "$base/admin/api/setup").required) {throw 'Fresh startup must require setup'}
    $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    $short = Invoke-WebRequest "$base/admin/api/setup" -SkipHttpErrorCheck -Method Post -ContentType application/json -Body '{"password":"short"}'
    if ($short.StatusCode -ne 400) {throw 'Weak setup password accepted'}
    Admin-Post 'setup' @{password=$password} | Out-Null
    if ((Invoke-RestMethod "$base/admin/api/setup").required) {throw 'Setup still enabled'}
    $repeat = Invoke-WebRequest "$base/admin/api/setup" -SkipHttpErrorCheck -Method Post -ContentType application/json -Body '{"password":"replacement-password"}'
    if ($repeat.StatusCode -ne 409) {throw 'Repeat setup accepted'}
    $hostBefore = docker compose -p $project exec -T proxy cat /data/oauth/chatgpt-host.json
    $record = @{version=2;activeProfileId='sample';pendingRegistrations=@();profiles=@(@{version=1;id='sample';label='Synthetic';clientId='test-client';status='connected';scopes=@('chatgpt.tokens.use.direct');savedAt='2026-01-01';credentials=@{accessToken='smoke-access-only';expiresAt=123456}})}
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($record | ConvertTo-Json -Depth 8 -Compress))) | docker compose -p $project exec -T proxy node dist/auth.js import
    Admin-Post 'users' @{name='smoke'} | Out-Null
    $token = (Admin-Post 'keys' @{user_id=1;name='smoke-key';quota=0}).token
    if (!$token) {throw 'Missing proxy key'}
    docker compose -p $project up --no-build -d --force-recreate
    Wait-Ready
    if ((Invoke-RestMethod "$base/admin/api/setup").required) {throw 'Setup reopened after restart'}
    $loginSession = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    Invoke-RestMethod "$base/admin/api/login" -WebSession $loginSession -Method Post -ContentType application/json -Body (@{password=$password} | ConvertTo-Json) | Out-Null
    $channel = Invoke-RestMethod "$base/admin/api/channel" -WebSession $session
    if (!$channel.session.sharing) {throw 'Imported authorization lost'}
    $hostAfter = docker compose -p $project exec -T proxy cat /data/oauth/chatgpt-host.json
    if (($hostBefore -join '') -ne ($hostAfter -join '')) {throw 'Host ID changed'}
    $cipher = docker compose -p $project exec -T proxy cat /data/oauth/chatgpt-auth.json
    if (($cipher -join '').Contains('smoke-access-only')) {throw 'Credentials exposed'}
    $r = Invoke-WebRequest "$base/v1/responses" -SkipHttpErrorCheck -Method Post -Headers @{Authorization="Bearer $token"} -ContentType application/json -Body '{"model":"x","input":"hi"}'
    if ($r.StatusCode -ne 429) {throw 'Quota was not preserved'}
    $logs = Invoke-RestMethod "$base/admin/api/logs" -WebSession $session
    if ($logs.rows[0].status -ne 'rejected') {throw 'Missing rejection log'}
    Write-Output 'Docker rebuild persistence, credential import, session and quota checks passed.'
} finally {
    docker compose -p $project down -v
    Pop-Location
    $env:PROXY_PORT = $oldPort
}
