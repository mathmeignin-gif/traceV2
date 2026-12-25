// Chargé avant l'affichage, pour éviter un flash clair en mode sombre.
try { if (JSON.parse(localStorage.getItem('trace')).dark) document.documentElement.classList.add('dark'); } catch { /* premier lancement */ }
