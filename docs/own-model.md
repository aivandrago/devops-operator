# Your own model

dop can run part of its work, or all of it, on a model you host: an OpenAI-compatible server (vLLM, llama.cpp
server, LM Studio, TGI, LiteLLM or another OpenAI-compatible gateway) or Ollama. Claude stays the default; you choose
per job which model answers, in which order models are tried, and whether anything may leave your network at all
(SPEC §5.1.1).

Why you would:

- **$0 a token for the cheap work.** The learn step, the wording of quick answers, the knowledge review, Slack sorting
  and summaries call a model often and need no tools. On your own GPU (or CPU) they cost nothing per token; Spend shows
  them as `own model · $0`, or as a share of the GPU hour if you give one.
- **Data stays in your network.** With `localOnly`, no prompt is sent to Claude or to any model outside your network;
  a job with no local model is refused before anything is sent, and tasks cannot reach hosted model APIs through the
  egress proxy either. For air-gapped installs and strict data rules.

What it does not change: polling (tickets, alerts, CI, Slack) never used a model, local or not. And an own model is not
as good as Claude at planning and at long steps with tools; see "Which model for what" before you route those.

## 1. Run a model next to dop

### Docker Compose

```sh
# Ollama: CPU, or a GPU (uncomment the deploy block in the file); fetches OWN_MODEL once
OWN_MODEL=qwen2.5:7b-instruct docker compose -f compose.yaml -f compose.own-model.yaml --profile ollama up -d

# vLLM: an NVIDIA GPU (the NVIDIA container toolkit installed), OpenAI-compatible, the fastest
VLLM_API_KEY=$(openssl rand -hex 24) VLLM_MODEL=Qwen/Qwen2.5-7B-Instruct VLLM_SERVED_NAME=qwen2.5-7b-instruct \
  docker compose -f compose.yaml -f compose.own-model.yaml --profile vllm up -d
```

The model is reached on the compose network only (`http://ollama:11434`, `http://vllm:8000/v1`); no port is published.
Both have a health check; `docker compose ps` shows `healthy` once the model can answer (vLLM: minutes on its first
start, while it downloads the weights).

### Kubernetes

```sh
kubectl apply -f kubernetes/own-model/ollama.yaml                       # CPU, or add nvidia.com/gpu: 1
kubectl -n hypersurgery wait --for=condition=complete job/ollama-pull --timeout=30m

kubectl -n hypersurgery create secret generic vllm-api-key --from-literal=key="$(openssl rand -hex 24)"
kubectl apply -f kubernetes/own-model/vllm.yaml                         # an NVIDIA GPU node
```

Each comes with a Service, readiness and liveness probes (vLLM also a startup probe for the first download), a volume
for the model files, and a NetworkPolicy that lets only dop's core (`app: dop-core`) reach it. Change the namespace if
yours is not `hypersurgery`.

The image tags are pinned in the files (Ollama 0.40.25; vLLM v0.35.0). vLLM's flags change between versions: if a
newer image refuses one, check `vllm serve --help` of that version.

### Something else

Any server with `POST <base>/chat/completions` in the OpenAI format works: llama.cpp `llama-server`, LM Studio,
Hugging Face TGI (its `/v1`), LiteLLM in front of several models, an OpenAI-compatible gateway of your cloud. A hosted
one (outside your network) is fine too: give it `location: external`; local only then refuses it.

## 2. Point dop at it

A **ModelProvider** says where the server is and which of its models dop may use. Paste it in Settings → AI → Models
→ "+ New model server", or put it in your resource folder. A new server, or a new address, kind, place or key, waits for
a second person (prompts go there); prices and the model list change at once.

```yaml
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelProvider
metadata: { name: local, workspace: acme }
spec:
  type: ollama                    # or openai (vLLM, llama.cpp, LM Studio, TGI, LiteLLM, gateways)
  url: http://ollama:11434        # openai: the base with /v1, e.g. http://vllm:8000/v1
  location: local                 # default; external = a hosted service, refused under local only
  # credential: vllm-key          # a model-api Credential when the server wants a key (vLLM --api-key, LiteLLM)
  models:
    - name: qwen2.5:7b-instruct   # the name the server knows (vLLM: --served-model-name)
      contextTokens: 16384        # default 8192; longer prompts are cut in the middle
      # tools: true               # only for a model that calls tools reliably; default false
      # usdPerMInput: 0           # a price per million tokens, for a paid gateway; default 0
  # gpuUsdPerHour: 1.20           # Spend counts each call's share of the machine's hour; default 0
  # timeout: 120s
```

A key: Connections → All sign-ins → **Own model endpoint** (name e.g. `vllm-key`), then a Credential
`{ type: model-api }` of the same name (examples/own-model/vllm.yaml). Plain http with a key is accepted only to a host
of your own network (a compose or cluster service name, a private address); otherwise use https.

Settings → AI → Models → **Check** asks the server for its model list (`GET /models`, Ollama `/api/tags`): no
prompt, it says whether each listed model is served.

A model is then named `<provider>/<model>`, e.g. `local/qwen2.5:7b-instruct`, wherever a model is named.

## 3. Choose which model does what

Add `spec.models` to the Workspace (or the Policy; a Policy route wins for the same key, and local only is on when
either says so):

```yaml
spec:
  models:
    localOnly: false
    routes:                                    # the first model that answers is used
      learn:        [local/qwen2.5:7b-instruct, claude-haiku-5-5]
      wording:      [local/qwen2.5:7b-instruct, claude-haiku-5-5]
      review:       [local/qwen2.5:7b-instruct]
      slack-sort:   [local/qwen2.5:7b-instruct]
      "playbook:red-ci":    [claude-sonnet-5-5]
      "agent:cluster-chat": [local/qwen2.5:32b-instruct, claude-sonnet-5-5]
```

The keys, most specific first: `playbook:<name>`, `agent:<name>`, the use, then `*` for everything else. Uses:
the task stages `triage`, `plan`, `execute`, `verify`, `report`; `chat`; and the jobs without tools `learn` (the learn
step), `wording` (quick answers), `review` (knowledge drafts and duplicates), `suggest` (Suggest with AI), `outbox`
(messages core writes), `slack-sort`, `slack-reply`, `issue` (an issue from the chat), `second-opinion`.
Without a route the model the caller names is used (the Agent's ModelConfig, `spec.context.learning.model`), then the
`fallback` list of that ModelConfig:

```yaml
kind: ModelConfig
metadata: { name: local-small, workspace: acme }
spec: { model: local/qwen2.5:7b-instruct, fallback: [claude-haiku-5-5] }
```

Rules the router keeps:

- **Tools.** A model without `tools: true` is never given a call with tools (task steps, verify, chat with tools): it
  is skipped and the next one in the list is tried. Learn, wording, review, summaries, triage, plan and report have no
  tools.
- **Fallback.** A job without tools moves to the next model after any error. A step with tools moves on only when the
  model gave no answer at all (down, timeout, HTTP 5xx, model not loaded, Claude over quota): once it has used tools it
  is never started again on another model. A Claude session that paused is not resumed on another model.
- **Same safety.** An own model's tool calls go through the same single policy check as Claude's: each call is checked
  for its input and decided by the Policy before it runs; a refused one goes back to the model as a refusal.
- **Local only.** `localOnly: true` drops every model outside your network (Claude, `location: external`) from every
  list. When nothing local is left the call is refused, audited as `model.refused`, and the job reports why; no byte
  is sent. The egress proxy also refuses the hosts of hosted model APIs (Anthropic, OpenAI, Azure OpenAI, Bedrock,
  Vertex and Gemini, Mistral, Cohere, Groq, Together, OpenRouter, DeepSeek, xAI and others) for every task, whatever
  its ToolServers allow. The dashboard shows a **Local only** badge (Settings → AI → Models) and the Spend bar says so.
  Turning it on takes effect at once; turning it off waits for a second person.

## 4. Which model for what

Guidance, not a promise: measure on your own tickets (section 6). Sizes are for 4-bit quantised weights in Ollama;
vLLM at 16 bits needs about four times the memory.

| dop job | Needs | Works well | Memory |
|---|---|---|---|
| learn, wording, review, summaries, Slack sorting | JSON out, no tools, short context | Qwen2.5 7B Instruct, Qwen3 8B, Llama 3.1 8B Instruct | 6–8 GB RAM or VRAM; a CPU does it, slowly |
| triage, plan, report | JSON out, judgement | Qwen2.5 32B / Qwen3 32B, Llama 3.3 70B, gpt-oss 20B/120B | 20–48 GB VRAM |
| chat and read-only steps with tools | reliable tool calls, 32k+ context | Qwen2.5 32B Instruct, Qwen3 30B-A3B, gpt-oss 120B (vLLM with a tool parser) | 24–80 GB VRAM |
| execute and verify (writes, long tool loops) | the best you have | Claude (Sonnet, Opus); an own model only after section 6 says so | |

Rough speeds: a 7B model on 8 CPU cores answers a learn call in tens of seconds; on one 24 GB GPU in about a second.
A tiny model (0.5B–1.5B) is enough to try the setup, not for real knowledge: it gives fewer and weaker facts, and the
learn step keeps what has no evidence out anyway.

For tools in vLLM start it with `--enable-auto-tool-choice --tool-call-parser hermes` (Qwen) or `llama3_json` (Llama);
in Ollama use a model whose template supports tools. Then set `tools: true` on that model.

## 5. Spend

Every call of an own model is a `model.usage` row like Claude's: its tokens, its cost (the provider's price per token,
0 when self-hosted, plus its share of `gpuUsdPerHour` by the time the call took), the provider and whether it is local.
Settings → Tokens lists it as `local/qwen2.5:7b-instruct · own model · $0` and adds a line "Of these, own model: N
tokens … $0 (self-hosted)"; the tooltip of the Inbox's Spend bar adds today's own-model tokens. Budgets count its cost like any
other, so a free model never stops the learn step's daily budget.

## 6. Is it good enough?

Before you route a job to an own model, compare it on your work:

- **Knowledge.** Route `learn` to it for a week. Each learn run records its model and how many nodes, links and facts
  went in at once or to review (the `knowledge.learn` audit rows, and the learned items on Knowledge); compare that, and how many
  of its facts people reject, with a week on Claude. Quick answers show who worded a
  question (`dop` or code): a model that keeps failing the schema leaves code's wording, and the log says so.
- **Second opinion.** Where your install has the second opinion on knowledge answers, let the own model propose and
  Claude check (or the other way round) and watch how often they disagree.
- **Tasks.** Run a playbook on it in dry-run (`autonomy: dry-run`), then compare its plans and reports with Claude's for
  the same kind of ticket; Improve and the task pages show the cost and the outcome of each.
- **Health.** "Check" on Settings → AI → Models; a fallback writes `fellBack` into that call's usage row with the
  reason, so you see how often your model was down.

## 7. Turn it off

Remove the routes (or the ModelProvider) and the work goes back to Claude. To stop the server:
`docker compose -f compose.yaml -f compose.own-model.yaml --profile ollama down` (add `-v` to delete the model files),
or `kubectl delete -f kubernetes/own-model/ollama.yaml`.
