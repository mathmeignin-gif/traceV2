# Tracé

Donne une distance, Tracé propose 3 parcours à pied ou à vélo : boucle, aller-retour, arrivée choisie ou arrivée proposée.

## Installer sur iPhone

1. Ouvre l'adresse de l'appli dans Safari.
2. Touche **Partager**, puis **Sur l'écran d'accueil**.
3. Ouvre Tracé depuis son icône et colle ta clé [openrouteservice](https://account.heigit.org) (compte gratuit).

La clé, les réglages, les favoris et l'historique restent sur le téléphone. **Ne mets jamais ta clé dans ce dépôt.**

## Développer

```sh
npm start        # http://localhost:8080
npm test         # moteur de calcul, suivi, version du cache
node tests/e2e.mjs   # scénario complet (demande Playwright)
npm run stamp    # à lancer après chaque modification, pour que les téléphones se mettent à jour
```

Aucune dépendance à installer et aucune étape de compilation : les fichiers sont servis tels quels.

| Fichier | Rôle |
|---|---|
| `js/engine.js` | Cherche les parcours, ajuste la distance, choisit les 3 meilleurs |
| `js/ors.js` | Appels à openrouteservice, limite de 38 par minute |
| `js/live.js` | Suivi pendant la sortie |
| `js/map.js`, `js/app.js` | Carte et écrans |
| `sw.js` | Fonctionnement sans réseau |

## Crédits

Carte © contributeurs [OpenStreetMap](https://www.openstreetmap.org/copyright). Itinéraires et adresses : [openrouteservice](https://openrouteservice.org) par HeiGIT. Bibliothèque [Leaflet](https://leafletjs.com) (BSD-2). Icônes [Pictogrammers](https://pictogrammers.com) (Apache 2.0). Polices Anton et Montserrat (SIL OFL).
