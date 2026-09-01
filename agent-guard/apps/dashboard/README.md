# Console opérateur

Next.js. Elle ne parle qu'à l'API du guard, et jamais depuis le navigateur : chaque
page est un composant serveur, chaque mutation une server action. La clé API vit
dans ce processus et n'est jamais envoyée au client.

```bash
GUARD_API_URL=http://127.0.0.1:3000 \
GUARD_API_KEY=agk_… \
pnpm --filter @agent-guard/dashboard run dev   # http://localhost:3200
```

| écran | à quoi il sert |
|---|---|
| Journal | toutes les décisions d'un agent, verdict et règles déclenchées ; on atterrit sur l'agent le plus actif |
| Décision | la vue forensique : transaction soumise, simulation, règles avec leurs détails, et l'état injecté qui permet de rejouer |
| Escalades | la file d'attente humaine, avec approbation et rejet, et le délai restant avant que la politique tranche |
| Politiques | l'éditeur YAML, validé par le même schéma que le moteur, qui publie une nouvelle version sans écraser l'ancienne |
| Clés API | émission et révocation ; le secret n'apparaît qu'une fois |

Il s'agit d'une console mono-compte : elle agit avec la clé qu'on lui donne. Ce
n'est pas une interface multi-locataires, et elle n'a pas d'authentification
propre — placez-la derrière la vôtre.
