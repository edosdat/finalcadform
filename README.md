# Contrôle terrain vocal

Application mobile-first (React + Vite) pour remplir un formulaire de contrôle
terrain par dictée vocale, avec retour visuel en temps réel.

## Le formulaire

3 champs, toujours visibles et éditables à la main :

| Champ          | Type                                  |
| -------------- | -------------------------------------- |
| `commentaire`   | texte libre                            |
| `conformite`    | choix unique : `conforme` / `non conforme` |
| `date_controle` | date (`YYYY-MM-DD`)                    |

## Comment ça marche

1. Le bouton micro démarre l'enregistrement via `MediaRecorder` (format natif
   `webm/opus`, aucune conversion côté client).
2. Le niveau sonore est analysé en continu (Web Audio API). Dès qu'un silence
   d'environ 1,5 seconde est détecté, le segment audio en cours est clôturé et
   envoyé, puis un nouveau segment démarre immédiatement — l'écoute n'est
   jamais interrompue.
3. Chaque segment part en `POST multipart/form-data` vers le webhook n8n
   configuré. Plusieurs segments peuvent être en cours de traitement en
   parallèle ; les mises à jour sont appliquées dans l'ordre où les réponses
   arrivent.
4. Le webhook doit répondre au format :
   ```json
   { "updates": [{ "field_id": "conformite", "value": "conforme" }] }
   ```
5. Les champs concernés flashent brièvement pour montrer ce qui vient d'être
   rempli. Chaque champ reste éditable manuellement en cas d'erreur de
   transcription.

## Démarrer le projet

```bash
npm install
npm run dev
```

L'app tourne alors sur `http://localhost:5173` (ou l'IP réseau, utile pour
tester sur un téléphone).

## Brancher le vrai webhook n8n

1. Copier `.env.example` en `.env` et renseigner l'URL du webhook :
   ```bash
   cp .env.example .env
   ```
   ```
   VITE_WEBHOOK_URL=https://votre-instance-n8n.example.com/webhook/controle-terrain
   ```
2. Dans `src/App.jsx`, passer `MOCK_MODE` à `false` (en haut du fichier). Le
   `fetch` réel vers `VITE_WEBHOOK_URL` prend alors le relais du mock qui
   simulait les réponses.

Tant que `MOCK_MODE` vaut `true`, les segments ne sont pas réellement envoyés :
une réponse simulée (avec latence réseau aléatoire) est renvoyée pour pouvoir
tester l'interface sans backend.

## Build

```bash
npm run build
npm run preview
```

## Notes techniques

- Si `MediaRecorder` n'est pas supporté par le navigateur, un message d'erreur
  clair s'affiche et le formulaire reste utilisable manuellement (pas de
  crash).
- Le seuil de silence (`SILENCE_THRESHOLD`) et sa durée
  (`SILENCE_DURATION_MS`) sont ajustables en haut de `src/App.jsx`.
- Tout le code (logique + styles) est regroupé dans `src/App.jsx` pour rester
  facile à brancher sur un flux n8n existant.
