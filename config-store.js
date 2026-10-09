const fs = require("node:fs");
const path = require("node:path");

const fichier = path.join(__dirname, "config.json");

const defaut = {
  traductionAuto: {
    salonId: null,
    actif: true,
    langue: "fr",
    ton: "naturel"
  },
  preferences: {}
};

function chargerConfig() {
  try {
    if (!fs.existsSync(fichier)) {
      sauvegarderConfig(defaut);
      return structuredClone(defaut);
    }

    const contenu = JSON.parse(fs.readFileSync(fichier, "utf8"));

    return {
      ...defaut,
      ...contenu,
      traductionAuto: {
        ...defaut.traductionAuto,
        ...(contenu.traductionAuto || {})
      },
      preferences: {
        ...(contenu.preferences || {})
      }
    };
  } catch (erreur) {
    console.error("Erreur de lecture de config.json :", erreur.message);
    throw erreur;
  }
}

function sauvegarderConfig(config) {
  const temporaire = fichier + ".tmp";
  fs.writeFileSync(temporaire, JSON.stringify(config, null, 2) + "\n");
  fs.renameSync(temporaire, fichier);
}

const config = chargerConfig();

module.exports = {
  config,
  sauvegarderConfig
};
