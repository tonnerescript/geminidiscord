
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const fichier = path.join(__dirname, "sauvegardes-myai.json");

function lireSauvegardes() {
  if (!fs.existsSync(fichier)) {
    return { version: 1, backups: [] };
  }

  const data = JSON.parse(fs.readFileSync(fichier, "utf8"));

  if (!data || !Array.isArray(data.backups)) {
    throw new Error("Fichier de sauvegardes invalide.");
  }

  return data;
}

function ecrireSauvegardes(data) {
  const temporaire = fichier + ".tmp";

  fs.writeFileSync(
    temporaire,
    JSON.stringify(data, null, 2) + "\n"
  );

  fs.renameSync(temporaire, fichier);
}

function trouverSauvegarde(nom) {
  const recherche = String(nom).trim().toLocaleLowerCase("fr");

  return lireSauvegardes().backups.find(
    item =>
      String(item.nom).trim().toLocaleLowerCase("fr") === recherche
  ) || null;
}

function creerSauvegarde(nom, contenu) {
  const data = lireSauvegardes();

  const existe = data.backups.some(
    item =>
      String(item.nom).trim().toLocaleLowerCase("fr") ===
      nom.trim().toLocaleLowerCase("fr")
  );

  if (existe) {
    throw new Error("Une sauvegarde porte déjà ce nom.");
  }

  const sauvegarde = {
    id: crypto.randomUUID(),
    nom,
    createdAt: new Date().toISOString(),
    ...contenu
  };

  data.backups.push(sauvegarde);
  ecrireSauvegardes(data);

  return sauvegarde;
}

module.exports = {
  creerSauvegarde,
  trouverSauvegarde
};
