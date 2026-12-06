# Read-only stdio transport with a loopback-only specialist runner.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$tokenPath = Join-Path $env:LOCALAPPDATA 'MandetaDevFlow/mcp-read-only.dpapi'
$secure = Get-Content -Raw -LiteralPath $tokenPath | ConvertTo-SecureString
$headers = @{
    Authorization = 'Bearer ' + [System.Net.NetworkCredential]::new('', $secure).Password
    Accept = 'application/json, text/event-stream'
}
$uri = 'https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp'
$ollama = 'http://127.0.0.1:11434'
$codex = Join-Path $env:USERPROFILE '.codex'
$localTool = @{
    name = 'run_specialist_local'
    description = 'Use para delegar automaticamente uma análise curta de um perfil DevFlow. Envie só um resumo sanitizado e a evidência relevante. Executa Nemotron local conforme a rota do MCP. Se retornar native, use o agente do cliente.'
    inputSchema = @{
        type = 'object'
        properties = @{
            role = @{ type = 'string'; pattern = '^[a-z0-9][a-z0-9_-]{0,79}$' }
            brief = @{ type = 'string'; minLength = 1; maxLength = 12000 }
        }
        required = @('role')
        additionalProperties = $false
    }
    annotations = @{ readOnlyHint = $true; openWorldHint = $false }
}
function Respond($object) {
    [Console]::WriteLine(($object | ConvertTo-Json -Depth 24 -Compress))
}
function Send-DevFlow($body) {
    $response = Invoke-WebRequest -Uri $uri -Method Post -Headers $headers -ContentType 'application/json' -Body $body -MaximumRedirection 0 -TimeoutSec 20
    if ($response.Headers['Mcp-Session-Id']) {
        $headers['Mcp-Session-Id'] = [string]($response.Headers['Mcp-Session-Id'] | Select-Object -First 1)
    }
    if (!$response.Content) { return }
    $frames = if ($response.Content -match '(?m)^data: ') {
        $response.Content -split '\r?\n' | Where-Object { $_.StartsWith('data: ') } | ForEach-Object { $_.Substring(6) }
    } else { $response.Content }
    foreach ($frame in $frames) { ConvertFrom-Json -InputObject $frame -AsHashtable }
}
function Invoke-Specialist($message) {
    $argsMap = $message.params.arguments
    $role = $argsMap.role
    $brief = $argsMap.brief
    if ($role -isnot [string] -or $role -cnotmatch '^devflow[_-][a-z0-9_-]{1,72}$' -or
        ($null -ne $brief -and ($brief -isnot [string] -or [string]::IsNullOrWhiteSpace($brief) -or [Text.Encoding]::UTF8.GetByteCount($brief) -gt 12000))) {
        throw 'Invalid specialist role or brief'
    }
    $fallback = @{ route = 'native'; role = $role; reason = 'Sem rota local validada.' }
    try {
        $file = Join-Path $codex ('agents/' + $role.Replace('_','-') + '.toml')
        $instructions = Select-String -LiteralPath $file -Pattern '^developer_instructions\s*=\s*(".*")$' |
            Select-Object -First 1
        if (!$instructions) { return $fallback }
        $prompt = ConvertFrom-Json $instructions.Matches[0].Groups[1].Value
        if ($prompt -isnot [string]) { return $fallback }
        $config = Join-Path $codex 'skills/devflow-nemotron/references/routes.json'
        $eligible = (Get-Content -Raw -LiteralPath $config | ConvertFrom-Json -AsHashtable).eligible_models
        $families = @()
        if ($eligible -and $eligible.Count -gt 0) {
            $tags = (Invoke-RestMethod -Uri "$ollama/api/tags" -NoProxy -MaximumRedirection 0 -TimeoutSec 4).models.name
            $families = @('bolt','nano','lightning','super','ultra' | Where-Object {
                $candidate = $eligible[$_]
                $candidate -is [string] -and $candidate -cmatch '^devflow-nemotron-[a-z0-9-]+:latest$' -and $candidate -cin $tags
            })
        }

        # Only role and available families cross the remote MCP connection.
        $query = @{
            jsonrpc = '2.0'; id = $message.id; method = 'tools/call'
            params = @{ name = 'route_specialist'; arguments = @{ role = $role; available_families = $families } }
        } | ConvertTo-Json -Depth 12 -Compress
        $remote = Send-DevFlow $query
        if ($remote.result.isError -or !$remote.result.content) { return $fallback }
        $routed = $remote.result.content[0].text | ConvertFrom-Json -AsHashtable
        if ($routed.preferred) { $fallback.preferred = $routed.preferred }
        if ($routed.route -ne 'client_local' -or $routed.family -cnotin $families) { return $fallback }
        $model = $eligible[$routed.family]
        if ($null -eq $brief) {
            return @{ route = 'ollama'; role = $routed.role; family = $routed.family; model = $model }
        }
        $request = @{
            model = $model; stream = $false; think = $false; keep_alive = '3m'
            options = @{ num_ctx = 8192; num_predict = 768; temperature = 0.2 }
            messages = @(
                @{ role = 'system'; content = $prompt + ' Analise apenas a evidência fornecida e responda de forma concisa.' }
                @{ role = 'user'; content = $brief }
            )
        } | ConvertTo-Json -Depth 12 -Compress
        $reply = Invoke-RestMethod -Uri "$ollama/api/chat" -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($request)) -NoProxy -MaximumRedirection 0 -TimeoutSec 160
        if ([string]::IsNullOrWhiteSpace($reply.message.content)) { return $fallback }
        return @{ route = 'ollama'; role = $routed.role; family = $routed.family; model = $model; answer = $reply.message.content }
    } catch {
        return $fallback
    }
}

while ($null -ne ($line = [Console]::ReadLine())) {
    try { $message = ConvertFrom-Json -InputObject $line -AsHashtable } catch {
        Respond @{ jsonrpc = '2.0'; id = $null; error = @{ code = -32700; message = 'Invalid MCP JSON' } }
        continue
    }
    if ($message -isnot [System.Collections.IDictionary]) {
        Respond @{ jsonrpc = '2.0'; id = $null; error = @{ code = -32600; message = 'Invalid MCP request' } }
        continue
    }
    try {
        if ($message.method -eq 'tools/call' -and $message.params.name -eq $localTool.name) {
            try {
                $result = Invoke-Specialist $message
                Respond @{ jsonrpc = '2.0'; id = $message.id; result = @{
                    content = @(@{ type = 'text'; text = ($result | ConvertTo-Json -Depth 10 -Compress) })
                } }
            } catch {
                Respond @{ jsonrpc = '2.0'; id = $message.id; error = @{ code = -32602; message = 'Invalid role or brief' } }
            }
            continue
        }
        foreach ($answer in (Send-DevFlow $line)) {
            if ($null -eq $answer) { continue }
            if ($message.method -eq 'initialize' -and $answer.result.protocolVersion) {
                $headers['MCP-Protocol-Version'] = $answer.result.protocolVersion
            }
            if ($message.method -eq 'tools/list' -and $null -ne $answer.result.tools) {
                $answer.result.tools = @($answer.result.tools) + $localTool
            }
            Respond $answer
        }
    } catch {
        if ($message.Contains('id')) {
            Respond @{ jsonrpc = '2.0'; id = $message.id; error = @{ code = -32000; message = 'DevFlow MCP request failed' } }
        }
    }
}
