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
  preferences: {},
  owners: [],
  serveurs: {}
};

function fusionnerTraduction(source = {}) {
  const traduction = {
    ...structuredClone(defaut.traductionAuto),
    ...(source || {})
  };

  if (!Array.isArray(traduction.salonsIds)) {
    traduction.salonsIds = traduction.salonId
      ? [traduction.salonId]
      : [];
  }

  if (!traduction.salonId && traduction.salonsIds.length) {
    traduction.salonId = traduction.salonsIds[0];
  }

  traduction.salons = { ...(traduction.salons || {}) };
  return traduction;
}

function chargerConfig() {
  try {
    if (!fs.existsSync(fichier)) {
      const nouvelle = structuredClone(defaut);
      sauvegarderConfig(nouvelle);
      return nouvelle;
    }

    const contenu = JSON.parse(fs.readFileSync(fichier, "utf8"));

    return {
      ...structuredClone(defaut),
      ...contenu,
      owners: Array.isArray(contenu.owners)
        ? [...new Set(
            contenu.owners
              .map(String)
              .filter(id => /^\d{17,20}$/.test(id))
          )]
        : [],
      traductionAuto: fusionnerTraduction(contenu.traductionAuto),
      preferences: { ...(contenu.preferences || {}) },
      serveurs: { ...(contenu.serveurs || {}) }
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

function obtenirConfigServeur(guildId) {
  if (!guildId) {
    throw new Error("Impossible de charger la configuration sans identifiant de serveur.");
  }

  config.serveurs ??= {};

  if (!config.serveurs[guildId]) {
    // Le premier serveur conserve les anciens réglages globaux.
    // Les serveurs suivants reçoivent des réglages indépendants par défaut.
    const premierServeur = Object.keys(config.serveurs).length === 0;
    const source = premierServeur
      ? config.traductionAuto
      : defaut.traductionAuto;

    config.serveurs[guildId] = {
      traductionAuto: fusionnerTraduction(source),
      sondages: [],
      annonces: []
    };

    sauvegarderConfig(config);
  } else {
    config.serveurs[guildId].traductionAuto = fusionnerTraduction(
      config.serveurs[guildId].traductionAuto
    );
  }

  config.serveurs[guildId].sondages ??= [];
  config.serveurs[guildId].annonces ??= [];

  return config.serveurs[guildId];
}

module.exports = {
  config,
  sauvegarderConfig,
  obtenirConfigServeur
};
