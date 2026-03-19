# SkullChat backend

Servidor **HTTP + WebSocket** em Node.js para o chat público **SkullChat** usado na página pública do AzuraCast. Pensado para correr em **127.0.0.1** (ou similar) e ser exposto na Internet via **Cloudflare Tunnel** (TLS termina no túnel; o serviço local usa HTTP puro).

## Requisitos

- **Node.js 20+**
- npm compatível

## Instalação

```bash
cd backend
npm install
```

## Configuração

Este projeto **não** inclui a dependência `dotenv`. Defina variáveis de ambiente no sistema, no script de arranque ou copie `.env.example` para um ficheiro e carregue-o manualmente (por exemplo com `export $(grep -v '^#' .env | xargs)` em Linux/macOS).

| Variável | Predefinição | Descrição |
|----------|--------------|-----------|
| `HOST` | `127.0.0.1` | Interface de escuta |
| `PORT` | `8081` | Porta TCP |
| `WS_PATH` | `/chat/ws` | Caminho do WebSocket (deve coincidir com o frontend) |
| `HEALTH_PATH` | `/chat/health` | Health check HTTP |
| `HISTORY_FILE` | `./data/chat-history.json` | Ficheiro JSON do histórico |
| `HISTORY_LIMIT` | `100` | Máximo de mensagens persistidas |
| `MAX_MESSAGE_LENGTH` | `500` | Tamanho máximo do texto (igual ao widget) |
| `MAX_PAYLOAD_BYTES` | `16384` | Tamanho máximo de frame WS |
| `RATE_LIMIT_COUNT` | `5` | Máximo de mensagens por janela |
| `RATE_LIMIT_WINDOW_MS` | `10000` | Janela do rate limit (ms) |
| `ALLOWED_ORIGINS` | *(vazio)* | Lista separada por vírgulas; se definida, só esses `Origin` no upgrade |
| `LOG_MESSAGES` | `true` | Registar conteúdo de mensagens (pré-visualização curta) |

Exemplo para produção atrás do túnel (ajuste o domínio):

```bash
set HOST=127.0.0.1
set PORT=8081
set ALLOWED_ORIGINS=https://radio.pablo.space
npm start
```

Para testar localmente com `wscat` sem header `Origin`, deixe `ALLOWED_ORIGINS` **vazio**.

## Como executar

```bash
npm start
```

Saída esperada no log: URL de escuta, caminhos de health e WebSocket, caminho do ficheiro de histórico.

## Endpoints

### `GET /chat/health`

Resposta JSON (200):

```json
{
  "ok": true,
  "service": "skullchat-backend",
  "uptimeSec": 123,
  "online": 4,
  "historyCount": 87
}
```

- `online`: clientes WebSocket que concluíram `join`.
- `historyCount`: mensagens de chat guardadas em memória (e persistidas, até `HISTORY_LIMIT`).

Qualquer outro caminho HTTP devolve **404**.

### WebSocket `GET …/chat/ws` (upgrade)

- Apenas o path configurado em `WS_PATH` aceita upgrade; outros paths fecham a ligação.
- Se `ALLOWED_ORIGINS` estiver definido, o header `Origin` tem de estar na lista; caso contrário o upgrade responde **403**.

## Protocolo (compatível com `skullchat-widget.js`)

### Cliente → servidor

1. **`join`** (obrigatório para participar no chat)

```json
{
  "type": "join",
  "username": "Skull1234",
  "color": "hsl(0, 70%, 45%)"
}
```

O servidor valida `username` com `/^Skull\d{4}$/`; se for inválido, gera um nome `Skull####`. A **cor** é sempre recalculada no servidor com o mesmo algoritmo do frontend (`hsl(hue, 70%, 45%)` com hue derivado do username).

2. **`message`**

```json
{
  "type": "message",
  "username": "…",
  "color": "…",
  "text": "conteúdo",
  "timestamp": 1712345678901
}
```

Após o `join`, **username** e **color** enviados aqui são **ignorados**; usa-se a identidade da sessão. O **timestamp** do cliente não é usado na mensagem difundida.

3. **`ping`** (heartbeat JSON do widget)

```json
{
  "type": "ping",
  "timestamp": 1712345678901
}
```

Resposta ao mesmo cliente:

```json
{
  "type": "pong",
  "timestamp": 1712345678901
}
```

(o eco do `timestamp` recebido quando é número.)

### Servidor → cliente

1. **`history`** — enviado ao cliente logo após `join` bem-sucedido.
2. **`message`** — mensagem de chat normalizada (timestamp do servidor).
3. **`system`** — eventos (entrada/saída, rate limit).
4. **`presence`** — `{ "type": "presence", "online": N }` (só conta quem fez `join`).
5. **`pong`** — resposta a `ping` JSON.

Mensagens de sistema **não** entram no histórico persistido.

## Testar o health check com curl

```bash
curl -s http://127.0.0.1:8081/chat/health
```

## Testar o WebSocket com wscat

Instale o `wscat` globalmente (`npm install -g wscat`) e, com `ALLOWED_ORIGINS` vazio:

```bash
wscat -c ws://127.0.0.1:8081/chat/ws
```

Depois envie (tecla Enter após colar a linha):

```text
{"type":"join","username":"Skull4242","color":"hsl(0,0%,0%)"}
```

```text
{"type":"message","username":"ignored","color":"ignored","text":"olá","timestamp":1}
```

```text
{"type":"ping","timestamp":12345}
```

Para testar com `ALLOWED_ORIGINS=https://radio.pablo.space`, o cliente tem de enviar esse `Origin` no handshake (o `wscat` padrão pode não enviar; use ambiente de teste sem a variável ou um cliente que defina o header).

## Cloudflare Tunnel

- O serviço local escuta **HTTP** (ex.: `http://127.0.0.1:8081`).
- No túnel, encaminhe o host público (ex.: `radio.pablo.space`) para esse upstream nas rotas que expõem `/chat/ws` e `/chat/health`.
- O browser usa **wss://** no público; o túnel trata TLS. Não é necessário TLS no `server.js`.

## Ficheiros de dados

- O diretório `data/` é criado automaticamente.
- `chat-history.json` guarda `{ "messages": [ … ] }` (apenas mensagens tipo chat, até `HISTORY_LIMIT`).
- Se o JSON estiver corrompido à arranque, o ficheiro é renomeado com sufixo `.corrupt.<timestamp>` e o histórico começa vazio.

## Segurança (resumo)

- Limite de tamanho de frames WebSocket (`MAX_PAYLOAD_BYTES`).
- Rate limit por ligação para mensagens de chat.
- Validação de `Origin` opcional.
- IPs: uso de `X-Forwarded-For` (primeiro valor) quando existir, caso contrário `remoteAddress`.
- Conteúdo tratado como texto; o frontend deve continuar a usar `textContent` (já faz no widget).

## Licença

Uso interno / projeto SkullChat.
