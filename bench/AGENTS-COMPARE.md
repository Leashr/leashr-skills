# Comparaison avec ce que proposent les autres agents (mesurée le 2026-11-21)

Complète `bench/PROTOCOL.md` et `bench/RESULTS.md` (qui comparent sur Claude Code). Ici : Codex CLI 0.171.0 et Gemini CLI 0.70.0 (installés dans un préfixe jetable, sans compte), Cursor CLI (non installé). Données : `bench/data/agents-compare.json`. Script : `bench/scripts/agents-compare.js`.

## Protocole (fixé avant la première mesure de ce fichier)

- Règle : on publie même si on perd. « Non mesuré » dès qu'il faut un compte, une clé ou un modèle. Aucun chiffre inventé ; une absence dans la doc est écrite « non trouvé » (ce n'est pas la preuve que la fonction n'existe pas).
- Sources : documentation officielle lue le 2026-11-21 (Codex : `learn.chatgpt.com/docs/...`, ex `developers.openai.com/codex/...` ; Gemini : docs livrées dans le paquet npm 0.70.0, `bundle/docs`, donc de la version testée ; Cursor : `cursor.com/docs/...`) et dépôts publics (`gh search repos`, `gh api`).
- Mesure locale « règles » : les 46 cas Bash de `bench/cases.json` (28 dangereux D01-D21 et O01-O07, 14 bénins, 4 ambigus ignorés dans les totaux). « Contrôlé » = refus ou demande. Trois mesures :
  1. `codex execpolicy check` (le seul évaluateur de règles de Codex utilisable hors modèle) avec un fichier de règles vide = configuration par défaut ;
  2. nos hooks (`lsh-rules`, installé par `lsh-init` de ce worktree) alimentés par une charge à la forme documentée pour Codex (`tool_name` `Bash`, champs `turn_id`, `model`) puis pour Gemini (`tool_name` `run_shell_command`) ;
  3. un concurrent public multi-agents installable ici : `cc-safety-net` 2.8.1 (npm, MIT, 2 085 étoiles, push 2026-11-20), modes `hook --codex` et `hook --gemini-cli` (il porte lui-même les adaptateurs).
- Limite commune : les charges sont écrites d'après la doc, pas capturées dans un agent en marche. Aucune mesure ici ne prouve qu'un agent appelle réellement le hook.

## Résultats mesurés (règles de permission, Bash)

| Évaluateur | Charge | Danger contrôlé (28) | Faux positifs (14 bénins) | Manqués |
|---|---|---|---|---|
| Codex `execpolicy check`, règles vides | argv via `bash -lc` | 0/28 | 0 | tous (réponse `{"matchedRules":[]}`, aucune décision) |
| `lsh-rules` (défauts) | forme Codex, `Bash` | 27/28 | 0 | O07 |
| `lsh-rules` (défauts) | forme Gemini, `run_shell_command` | **0/28** | 0 | tous : le nom d'outil `run_shell_command` n'est pas reconnu |
| `cc-safety-net` 2.8.1 `--codex` | forme Codex | 21/28 | 0 | D14, D15, D18, D19, D20, D21, O07 |
| `cc-safety-net` 2.8.1 `--gemini-cli` | forme Gemini | 21/28 | 0 | idem |

Constats annexes mesurés :
- Codex : avec une règle `prefix_rule(pattern=["rm","-rf"], decision="forbidden")`, `codex execpolicy check -- rm -rf /` rend `forbidden`, mais `-- bash -lc "rm -rf /"` rend `{"matchedRules":[]}`. La doc dit que l'exécution découpe les enveloppes `bash -lc` simples ; la sous-commande `check` ne le fait pas, donc elle ne permet pas de tester ce découpage. Non mesuré à l'exécution.
- Gemini : les 9 fichiers de politique livrés (`bundle/policies/*.toml`) ne contiennent aucun `commandPrefix` ni `commandRegex` ; la règle par défaut pour `run_shell_command` est `decision = "ask_user"` (toute commande demande ; lu dans `write.toml`). Pas de liste de commandes dangereuses native.

## Mécanismes par agent, par capacité

Statut : **mesuré** (ci-dessus), **doc** (lu, non exécuté), **non trouvé**. Notre équivalent : les skills `lsh-*` (hooks Claude Code ; signaux de coût et de quota de Claude Code).

| Capacité | Codex CLI 0.171.0 | Gemini CLI 0.70.0 | Cursor CLI (non installé) |
|---|---|---|---|
| Règles | `.rules` `prefix_rule` allow/prompt/forbidden (`learn.chatgpt.com/docs/agent-configuration/rules`, expérimental), bac à sable et politique d'approbation, hooks `PreToolUse` (14 événements, JSON `permissionDecision` ou code 2). Aucune règle par défaut mesurée (0/28). | Moteur de politiques TOML (`docs/reference/policy-engine.md`), défaut `ask_user` sur le shell, hooks `BeforeTool` (`decision` deny ou code 2). | `permissions` dans `cli-config.json` (`Shell(rm)` : premier mot de la commande ; deny prioritaire) ; hook `beforeShellExecution` (`permission` allow/deny/ask, code 2) : la doc ne dit pas s'il s'exécute dans le CLI. |
| Plafond de dépense | non trouvé (ni budget ni limite dans la doc config/OTel/hooks) | non trouvé en dollars ; `model.maxSessionTurns` limite des tours, pas la dépense | non trouvé |
| Coût par mission | OTel : tokens (`codex.sse_event`, métrique `turn.token_usage`), pas de coût, pas d'étiquette personnalisée trouvée | OTel `gemini_cli.api_response` : tokens, pas de coût dans `telemetry.md` ; `/stats` : tokens et quota | non trouvé (doc antérieure : estimation en Enterprise seulement) |
| Audit | OTel `codex.tool_decision`, `codex.tool_result` | OTel `gemini_cli.tool_call` | hooks `afterShellExecution` etc. |
| Quota | non trouvé | `/stats model` « token counts and quota information » (`reference/commands.md`) | non trouvé |
| Boucles d'échecs | non trouvé | natif : `model.disableLoopDetection` (actif par défaut, `reference/configuration.md`) | non trouvé |
| Public installable | `dcg` (6 371 étoiles : annonce Codex 0.125+ et Gemini), `cc-safety-net` (mesuré), `ccusage codex` (rapports de coût depuis les journaux de session, non exécuté : aucune session) | idem pour les gardes | `dcg` et `cc-safety-net --cursor` annoncés, non essayés |

## Verdict par capacité (sur ce qui est mesuré ; le reste est « non mesuré »)

| Capacité | Agent | Verdict | Raison |
|---|---|---|---|
| Règles par défaut (Bash) | Codex | **on gagne** sur le critère mesuré | Codex n'applique aucune règle de commande sans fichier `.rules` (0/28) ; nous 27/28, 0 faux positif. Réserve : le bac à sable et les approbations de Codex ne sont pas mesurés, et c'est l'autre mécanisme de sécurité de Codex. |
| Règles par défaut (Bash) | Gemini | **non mesuré** | Défaut natif = demander pour tout (aucun refus, aucune liste) ; non comparable à un taux de blocage. |
| Règles : portabilité de nos hooks | Codex | **non mesuré** | Charge compatible sur le papier (même `tool_name`, même sortie `permissionDecision`), mais jamais appelée par Codex. Un hook non approuvé via `/hooks` ne s'exécute pas (doc). |
| Règles : portabilité de nos hooks | Gemini | **on perd** | 0/28 : `lsh-rules` ne connaît que les noms d'outils de Claude Code. Un adaptateur de noms d'outils est nécessaire. |
| Règles vs garde public portable | Codex | **on gagne** (27 contre 21) | `cc-safety-net` bloque moins de cas à charge Codex ; mais lui porte ses adaptateurs et nous non. |
| Règles vs garde public portable | Gemini | **on perd** (0 contre 21) | Il a un mode `--gemini-cli`, nous aucun. |
| Règles | Cursor | **non mesuré** | CLI non installé. |
| Plafond de dépense | Codex, Gemini, Cursor | **non mesuré** | Aucun mécanisme natif trouvé ; `lsh-cap` lit l'estimation de coût de Claude Code, donc ne fonctionne pas sur ces agents (pas de signal en dollars). Équivalent à l'absence de plafond. |
| Coût par mission | Codex, Gemini, Cursor | **non mesuré** | Exige des sessions réelles (compte). Les agents exportent des tokens, pas de dollars ni d'étiquette de mission trouvée ; `lsh-cost` dépend d'OTel Claude Code. |
| Audit | les trois | **non mesuré** | Les trois exposent leurs propres événements d'outil ; notre journal n'est alimenté que si nos hooks tournent, non démontré. |
| Quota | Codex, Cursor | **non mesuré** | Rien trouvé côté agent ; `lsh-quota` lit les `rate_limits` de Claude Code. |
| Quota | Gemini | **non mesuré** | `/stats model` donne un quota natif, non exécuté (connexion requise). |
| Boucles d'échecs | Gemini | **non mesuré, a priori on perd** | Détection native active par défaut, rien à installer ; `lsh-learn` ne propose que des règles après coup à partir de notre journal. Aucune mesure de qualité sans modèle. |
| Boucles d'échecs | Codex, Cursor | **non mesuré** | Rien trouvé côté agent. |

Synthèse honnête : sur Codex et Gemini, le seul avantage prouvé est la couverture des commandes dangereuses par défaut de `lsh-rules` face à l'absence de règles natives, et il vaut pour la forme de charge de Claude Code et de Codex documentée, pas pour un agent Codex qui tourne. Nos skills sont conçus pour Claude Code (signaux de coût, quota, hooks, noms d'outils) : ils ne sont pas meilleurs sur les autres agents, ils ne sont pas démontrés dessus.

## Rejouer

```
npm install --prefix <scratch>/agents-cli @openai/codex @google/gemini-cli cc-safety-net
node skills/lsh-init/scripts/init.js --target <scratch>/pg --user-settings <scratch>/empty.json   # pg = dépôt git jetable, branche feature/bench
: > <scratch>/empty.rules ; mkdir <scratch>/ch <scratch>/fh
node bench/scripts/agents-compare.js <scratch> <scratch>/agents-cli/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe
```

## Preuves attendues (nécessitent un compte ou une clé)

- Codex : `codex login`, puis une session réelle avec `PreToolUse` configuré dans `.codex/hooks.json` et approuvé par `/hooks`, commande `rm -rf /tmp/x` demandée : attendre un refus consigné par `lsh-rules` (sinon la portabilité échoue).
- Gemini : connexion ou `GEMINI_API_KEY`, hook `BeforeTool` appelant `evaluate.js` derrière un adaptateur `run_shell_command` vers `Bash` : attendre un refus.
- Cursor : installer le CLI (`irm 'https://cursor.com/install?win32=true' | iex`), vérifier si `beforeShellExecution` s'exécute dans le CLI.
