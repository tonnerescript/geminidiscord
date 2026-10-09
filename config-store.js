const fs = require("node:fs");
const path = require("node:path");

const fichier = path.join(__dirname, "config.json");

const defaut = {
  traductionAuto: {
    salonId: null,
    salonsIds: [],
    salons: {},
    actif: true,
    langue: "fr",
    ton: "naturel"
  },
  preferences: {}
};

function chargerConfig() {
  try {
    if (!fs.existsSync(fichier)) {
      sauvegarderConfig(structuredClone(defaut));
      return structuredClone(defaut);
    }

    const contenu = JSON.parse(fs.readFileSync(fichier, "utf8"));
    const traduction = {
      ...defaut.traductionAuto,
      ...(contenu.traductionAuto || {})
    };

    if (!Array.isArray(traduction.salonsIds)) {
      traduction.salonsIds = traduction.salonId
        ? [traduction.salonId]
        : [];
    }

    if (!traduction.salonId && traduction.salonsIds.length) {
      traduction.salonId = traduction.salonsIds[0];
    }

    return {
      ...defaut,
      ...contenu,
      traductionAuto: traduction,
      preferences: { ...(contenu.preferences || {}) }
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
