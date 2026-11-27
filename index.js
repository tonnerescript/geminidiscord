const archiver = require("archiver");
require("dotenv").config();

const {
  config,
  sauvegarderConfig,
  obtenirConfigServeur
} = require("./config-store");

const {
  creerSauvegarde,
  trouverSauvegarde
} = require("./backup-store");

const implantationsEnAttente = new Map();

const {
  EmbedBuilder,
  AttachmentBuilder,
  Client,
  GatewayIntentBits,
  Partials,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelSelectMenuBuilder,
  StringSelectMenuBuilder,
  ChannelType,
  PermissionsBitField,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder
} = require("discord.js");

const { GoogleGenAI } = require("@google/genai");

// ======================================================
// SONDAGES IA V5
// ======================================================

function creerEmbedSondage(sondage) {
  const total = Object.keys(sondage.votes || {}).length;

  const lignes = sondage.options.map((option, index) => {
    const nombre = Object.values(sondage.votes || {})
      .filter(vote => Number(vote) === index).length;

    const pourcentage = total
      ? Math.round(nombre / total * 100)
      : 0;

    return `**${index + 1}. ${option}**\n🗳️ ${nombre} vote(s) — ${pourcentage}%`;
  });

  return new EmbedBuilder()
    .setColor(sondage.closed ? 0x747F8D : 0x5865F2)
    .setTitle("📊 " + sondage.question)
    .setDescription(
      lignes.join("\n\n") +
      `\n\n👥 **Total des votes : ${total}**`
    )
    .setFooter({
      text: `Sondage ${sondage.id} • ${sondage.closed ? "Terminé" : "Vote ouvert"}`
    })
    .setTimestamp(new Date(sondage.createdAt));
}

function creerBoutonsSondage(sondage) {
  const ligne = new ActionRowBuilder();

  sondage.options.forEach((option, index) => {
    const dejaVote = Object.values(sondage.votes || {})
      .some(vote => Number(vote) === index);

    ligne.addComponents(
      new ButtonBuilder()
        .setCustomId(`myai_sondage_vote:${sondage.id}:${index}`)
        .setLabel(option.slice(0, 80))
        .setStyle(
          sondage.closed
            ? ButtonStyle.Secondary
            : ButtonStyle.Primary
        )
        .setDisabled(Boolean(sondage.closed))
    );
  });

  return [ligne];
}

// ======================================================
// MESSAGES / MENTIONS
// ======================================================

// ======================================================
// CONFIGURATION
// ======================================================

const MODELES = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite"
];

// Timeout normal
const TIMEOUT_NORMAL = 2000;

// Timeout pour gros textes / traductions
const TIMEOUT_LONG = 5000;

// Mémoire par utilisateur
const MAX_MEMORY = 20;

// Combien de temps on évite un modèle après une erreur
const COOLDOWN_ERREUR = 60 * 1000;

// ======================================================
// CLIENT DISCORD
// ======================================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences
  ],
  partials: [
    Partials.Channel,
    Partials.Message
  ]
});

// ======================================================
// GEMINI
// ======================================================

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY
});

// ======================================================
// GESTION DES OWNERS
// ======================================================

function obtenirOwners() {
  const ownersConfig = Array.isArray(config.owners)
    ? config.owners.map(String)
    : [];

  const ownerPrincipal = String(
    process.env.OWNER_ID || ""
  ).trim();

  const liste = [
    ...ownersConfig,
    ...( /^\d{17,20}$/.test(ownerPrincipal)
      ? [ownerPrincipal]
      : [])
  ];

  return [...new Set(
    liste.filter(id => /^\d{17,20}$/.test(id))
  )];
}

function estOwner(userId) {
  return obtenirOwners().includes(String(userId));
}


// ======================================================
// STOCKAGE
// ======================================================

const conversations = new Map();
const copies = new Map();
const reponsesActions = new Map();
const modesUtilisateur = new Map();

function obtenirModeUtilisateur(userId) {
  return modesUtilisateur.get(userId) || "rapide";
}

function obtenirModeEffectif(userId, question = "") {
  const mode = obtenirModeUtilisateur(userId);

  if (mode !== "auto") {
    return mode;
  }

  const texte = String(question || "").trim();
  const sujet = detecterSujet(texte);

  if (
    sujet === "code" ||
    sujet === "depannage" ||
    sujet === "explication" ||
    texte.length > 1200
  ) {
    return "precis";
  }

  return "rapide";
}
const questionsRegeneration = new Map();



// ======================================================
// LIMITEUR GLOBAL DES OPERATIONS IA
// ======================================================

const fileAttenteIA = [];
let operationsIAActives = 0;
const LIMITE_OPERATIONS_IA = 3;

function executerAvecLimiteIA(tache) {
  return new Promise((resolve, reject) => {
    fileAttenteIA.push({ tache, resolve, reject });
    traiterFileIA();
  });
}

function traiterFileIA() {
  while (
    operationsIAActives < LIMITE_OPERATIONS_IA &&
    fileAttenteIA.length > 0
  ) {
    const operation = fileAttenteIA.shift();
    operationsIAActives++;

    Promise.resolve()
      .then(() => operation.tache())
      .then(operation.resolve)
      .catch(operation.reject)
      .finally(() => {
        operationsIAActives--;
        traiterFileIA();
      });
  }
}



// Dernier modèle qui a fonctionné
let dernierModeleOK = null;

// Modèles temporairement bloqués
const modelesCooldown = new Map();

// ======================================================
// UTILITAIRES
// ======================================================

function obtenirMessageErreur(error) {
  return String(
    error?.message ||
    error?.error?.message ||
    error ||
    ""
  );
}

function estErreurQuota(error) {
  const message =
    obtenirMessageErreur(error).toLowerCase();

  return (
    message.includes("429") ||
    message.includes("resource_exhausted") ||
    message.includes("quota exceeded") ||
    message.includes("quota") ||
    message.includes("rate limit")
  );
}

function estErreurSaturation(error) {
  const message =
    obtenirMessageErreur(error).toLowerCase();

  return (
    message.includes("503") ||
    message.includes("unavailable") ||
    message.includes("high demand") ||
    message.includes("temporarily unavailable") ||
    message.includes("overloaded") ||
    message.includes("service unavailable")
  );
}

function estModeleIndisponible(error) {
  const message =
    obtenirMessageErreur(error).toLowerCase();

  return (
    message.includes("404") ||
    message.includes("not_found") ||
    message.includes("not found") ||
    message.includes("no longer available")
  );
}

function estTimeout(error) {
  return obterMessageTimeout(error);
}

function obterMessageTimeout(error) {
  const message =
    obtenirMessageErreur(error);

  return message.includes(
    "TIMEOUT_GEMINI"
  );
}

// ======================================================
// COOLDOWN MODELE
// ======================================================

function mettreModeleEnCooldown(
  modele,
  duree = COOLDOWN_ERREUR
) {
  const jusqua =
    Date.now() + duree;

  modelesCooldown.set(
    modele,
    jusqua
  );

  console.log(
    `⏸️ ${modele} ignoré pendant ${Math.round(duree / 1000)}s`
  );
}

function modeleDisponible(modele) {
  const jusqua =
    modelesCooldown.get(modele);

  if (!jusqua) {
    return true;
  }

  if (Date.now() >= jusqua) {
    modelesCooldown.delete(
      modele
    );

    return true;
  }

  return false;
}

function obtenirTempsCooldown(modele) {
  const jusqua =
    modelesCooldown.get(modele);

  if (!jusqua) {
    return 0;
  }

  return Math.max(
    0,
    jusqua - Date.now()
  );
}

// ======================================================
// EXTRACTION DU RETRY-DELAY GEMINI
// ======================================================

function obtenirRetryDelay(error) {
  const message =
    obtenirMessageErreur(error);

  const match =
    message.match(
      /retryDelay["']?\s*:\s*["']?(\d+)s/i
    );

  if (!match) {
    return null;
  }

  const secondes =
    Number(match[1]);

  if (
    !Number.isFinite(secondes) ||
    secondes <= 0
  ) {
    return null;
  }

  return secondes * 1000;
}

// ======================================================
// LANGUES
// ======================================================

const LANGUES = {
  anglais: "anglais",
  english: "anglais",
  en: "anglais",

  français: "français",
  francais: "français",
  french: "français",
  francais: "français",
  fr: "français",

  espagnol: "espagnol",
  spanish: "espagnol",
  es: "espagnol",

  allemand: "allemand",
  german: "allemand",
  de: "allemand",

  italien: "italien",
  italian: "italien",
  it: "italien",

  portugais: "portugais",
  portuguese: "portugais",
  pt: "portugais",

  angolais: "portugais d'Angola",
  angola: "portugais d'Angola",
  "portugais angolais": "portugais d'Angola",
  "portugais d'angola": "portugais d'Angola",

  arabe: "arabe",
  arabic: "arabe",
  ar: "arabe",

  néerlandais: "néerlandais",
  neerlandais: "néerlandais",
  dutch: "néerlandais",

  japonais: "japonais",
  japanese: "japonais",
  ja: "japonais",

  chinois: "chinois",
  chinese: "chinois",
  zh: "chinois",

  coréen: "coréen",
  coreen: "coréen",
  korean: "coréen",
  ko: "coréen",

  russe: "russe",
  russian: "russe",
  ru: "russe",

  polonais: "polonais",
  polish: "polonais",
  pl: "polonais",

  turc: "turc",
  turkish: "turc",
  tr: "turc",

  grec: "grec",
  greek: "grec",
  el: "grec",

  suédois: "suédois",
  suedois: "suédois",
  swedish: "suédois",
  sv: "suédois",

  danois: "danois",
  danish: "danois",
  da: "danois",

  norvégien: "norvégien",
  norvegien: "norvégien",
  norwegian: "norvégien",
  no: "norvégien",

  finnois: "finnois",
  finnish: "finnois",
  fi: "finnois",

  tchèque: "tchèque",
  tcheque: "tchèque",
  czech: "tchèque",
  cs: "tchèque",

  hongrois: "hongrois",
  hungarian: "hongrois",
  hu: "hongrois",

  indonésien: "indonésien",
  indonesien: "indonésien",
  indonesian: "indonésien",
  id: "indonésien",

  thaï: "thaï",
  thai: "thaï",
  th: "thaï",

  vietnamien: "vietnamien",
  vietnamese: "vietnamien",
  vi: "vietnamien",

  ukrainien: "ukrainien",
  ukrainian: "ukrainien",
  uk: "ukrainien",

  hindi: "hindi",
  hi: "hindi",

  hébreu: "hébreu",
  hebreu: "hébreu",
  hebrew: "hébreu",
  he: "hébreu",

  roumain: "roumain",
  romanian: "roumain",
  ro: "roumain",

  bulgare: "bulgare",
  bulgarian: "bulgare",
  bg: "bulgare",

  croate: "croate",
  croatian: "croate",
  hr: "croate"
};

function obtenirLangue(langue) {
  if (!langue) {
    return null;
  }

  const propre =
    langue
      .toLowerCase()
      .trim()
      .replace(/[.,!?;:]+$/g, "");

  return LANGUES[propre] || null;
}

// ======================================================
// DETECTION TRADUCTION
// ======================================================


function corrigerNomLangue(nom) {
  if (!nom) return nom;

  const brut = String(nom)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  const alias = {
    "fr": "français",
    "fra": "français",
    "francais": "français",
    "francai": "français",
    "franc": "français",
    "frnce": "français",
    "france": "français",

    "en": "anglais",
    "eng": "anglais",
    "anglais": "anglais",
    "anglai": "anglais",
    "anglait": "anglais",
    "englais": "anglais",

    "es": "espagnol",
    "esp": "espagnol",
    "espagnol": "espagnol",
    "espagn": "espagnol",
    "espagnole": "espagnol",

    "de": "allemand",
    "all": "allemand",
    "allemand": "allemand",
    "allemend": "allemand",

    "it": "italien",
    "italien": "italien",
    "italienn": "italien",

    "pt": "portugais",
    "portugais": "portugais",
    "portugai": "portugais",
    "portugal": "portugais",

    "nl": "néerlandais",
    "neerlandais": "néerlandais",
    "neerlandai": "néerlandais",

    "ru": "russe",
    "russe": "russe",

    "uk": "ukrainien",
    "ukrainien": "ukrainien",

    "ar": "arabe",
    "arabe": "arabe",

    "ja": "japonais",
    "japonais": "japonais",

    "zh": "chinois",
    "chinois": "chinois",

    "ko": "coréen",
    "coreen": "coréen",
    "coréen": "coréen",

    "hi": "hindi",
    "hindi": "hindi",

    "tr": "turc",
    "turc": "turc"
  };

  if (alias[brut]) {
    return alias[brut];
  }

  const langues = Object.keys(LANGUES || {});

  function distance(a, b) {
    const dp = Array.from(
      { length: a.length + 1 },
      () => Array(b.length + 1).fill(0)
    );

    for (let i = 0; i <= a.length; i++) dp[i][0] = i;
    for (let j = 0; j <= b.length; j++) dp[0][j] = j;

    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i][j] =
          a[i - 1] === b[j - 1]
            ? dp[i - 1][j - 1]
            : 1 + Math.min(
                dp[i - 1][j],
                dp[i][j - 1],
                dp[i - 1][j - 1]
              );
      }
    }

    return dp[a.length][b.length];
  }

  let meilleur = null;
  let meilleureDistance = Infinity;

  for (const langue of langues) {
    const normalisee = langue
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");

    const d = distance(brut, normalisee);

    if (d < meilleureDistance) {
      meilleureDistance = d;
      meilleur = langue;
    }
  }

  if (
    meilleur &&
    meilleureDistance <= Math.max(2, Math.floor(brut.length * 0.35))
  ) {
    return meilleur;
  }

  return nom;
}

function analyserTraduction(texte) {
  if (!texte) {
    return null;
  }

  const contenu =
    texte.trim();

  // ----------------------------------------------
  // "traduit en anglais bonjour"
  // ----------------------------------------------

  let match =
    contenu.match(
      /^(?:traduis|traduit|traduire|traduction)\s+(?:en\s+)?([a-zA-ZÀ-ÿ-]+)\s*(?:[:,-]\s*|\s+)([\s\S]+)$/i
    );

  if (match) {
    const langue =
      obtenirLangue(match[1]);

    if (langue) {
      return {
        langue,
        texte: match[2].trim()
      };
    }
  }

  // ----------------------------------------------
  // "translate to english bonjour"
  // ----------------------------------------------

  match =
    contenu.match(
      /^translate\s+(?:to|into)\s+([a-zA-ZÀ-ÿ-]+)\s*[:,-]?\s*([\s\S]+)$/i
    );

  if (match) {
    const langue =
      obtenirLangue(match[1]);

    if (langue) {
      return {
        langue,
        texte: match[2].trim()
      };
    }
  }

  // ----------------------------------------------
  // "anglais : bonjour"
  // ----------------------------------------------

  match =
    contenu.match(
      /^(?:en\s+)?([a-zA-ZÀ-ÿ-]+)\s*:\s*([\s\S]+)$/i
    );

  if (match) {
    const langue =
      obtenirLangue(match[1]);

    if (langue) {
      return {
        langue,
        texte: match[2].trim()
      };
    }
  }

  // ----------------------------------------------
  // NOUVEAU :
  // "bonjour ... Traduit en français"
  // ----------------------------------------------

  match =
    contenu.match(
      /^([\s\S]+?)\s+(?:traduis|traduit|traduire|traduction)\s+(?:en\s+)?([a-zA-ZÀ-ÿ-]+)\s*[.!?]*$/i
    );

  if (match) {
    const langue =
      obtenirLangue(match[2]);

    if (langue) {
      return {
        langue,
        texte: match[1].trim()
      };
    }
  }

  // ----------------------------------------------
  // "bonjour ... translate to english"
  // ----------------------------------------------

  match =
    contenu.match(
      /^([\s\S]+?)\s+(?:translate|traduire)\s+(?:to|en|into)\s+([a-zA-ZÀ-ÿ-]+)\s*[.!?]*$/i
    );

  if (match) {
    const langue =
      obtenirLangue(match[2]);

    if (langue) {
      return {
        langue,
        texte: match[1].trim()
      };
    }
  }

  return null;
}

// ======================================================
// MEMOIRE
// ======================================================

function obtenirConversation(userId) {
  if (!conversations.has(userId)) {
    conversations.set(userId, []);
  }

  return conversations.get(userId);
}

function ajouterConversation(userId, role, contenu) {
  const conversation = obtenirConversation(userId);

  if (typeof contenu !== "string" || !contenu.trim()) {
    return;
  }

  // Évite qu'un message énorme encombre toute la mémoire.
  const contenuNettoye = contenu.trim().slice(0, 6000);

  conversation.push({
    role,
    contenu: contenuNettoye,
    date: Date.now()
  });

  // MAX_MEMORY représente le nombre de paires question/réponse.
  while (conversation.length > MAX_MEMORY * 2) {
    conversation.shift();
  }
}

function construireHistorique(userId) {
  const conversation = obtenirConversation(userId);

  if (!conversation.length) {
    return "";
  }

  return conversation
    .slice(-(MAX_MEMORY * 2))
    .map(message => {
      const nom =
        message.role === "user"
          ? "Utilisateur"
          : "Myai";

      return `${nom}: ${message.contenu}`;
    })
    .join("\n");
}

// ======================================================
// TIMEOUT
// ======================================================

async function avecTimeout(
  promise,
  ms
) {
  let timer;

  const timeout =
    new Promise(
      (_, reject) => {
        timer =
          setTimeout(() => {
            reject(
              new Error(
                `TIMEOUT_GEMINI_${ms}`
              )
            );
          }, ms);
      }
    );

  try {
    return await Promise.race([
      promise,
      timeout
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// APPEL MODELE
// ======================================================

async function appelerModele(
  modele,
  prompt,
  timeout
) {
  console.log(
    `🤖 Modèle : ${modele}`
  );

  const debut =
    Date.now();

  const requete =
    ai.models.generateContent({
      model: modele,
      contents: prompt
    });

  const response =
    await avecTimeout(
      requete,
      timeout
    );

  const texte =
    response?.text;

  if (
    !texte ||
    !texte.trim()
  ) {
    throw new Error(
      "Réponse Gemini vide."
    );
  }

  const duree =
    Date.now() - debut;

  console.log(
    `✅ Réponse avec ${modele} (${duree} ms)`
  );

  return texte.trim();
}

// ======================================================
// 🎨 GÉNÉRATION D'IMAGES
// ======================================================



// ======================================================
// 🤖 CHOIX AUTOMATIQUE DU MODÈLE
// ======================================================

function choisirModeleAutomatique(
  question,
  sujet,
  mode
) {

  const texte =
    String(question || "")
      .toLowerCase();

  // 🧠 Demande précise ou complexe
  if (
    mode === "precis" ||
    texte.length > 2500 ||
    sujet === "code" ||
    sujet === "depannage"
  ) {
    return "gemini-3.8-flash";
  }

  // 🌍 Traduction
  if (
    sujet === "traduction"
  ) {
    return "gemini-3.7-flash";
  }

  // 🧮 Calcul / questions simples
  if (
    sujet === "calcul" ||
    texte.length < 120
  ) {
    return "gemini-3.6-flash";
  }

  // ⚡ Par défaut
  return "gemini-3.5-flash-lite";
}

// ======================================================
// 🧠 DÉTECTION AUTOMATIQUE DU SUJET
// ======================================================

function detecterSujet(texte) {

  if (!texte || !texte.trim()) {
    return "discussion";
  }

  const contenu =
    texte
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");

  const sujets = {
    code: [
      "code",
      "javascript",
      "python",
      "node",
      "discord.js",
      "html",
      "css",
      "java",
      "c++",
      "php",
      "erreur",
      "bug",
      "programmation",
      "programmer",
      "fonction",
      "script",
      "terminal",
      "termux"
    ],

    traduction: [
      "traduis",
      "traduire",
      "traduction",
      "translate",
      "translation",
      "anglais",
      "francais",
      "espagnol",
      "allemand",
      "italien",
      "portugais"
    ],

    explication: [
      "explique",
      "expliquer",
      "comment fonctionne",
      "pourquoi",
      "c'est quoi",
      "qu'est-ce que",
      "definition",
      "définition"
    ],

    calcul: [
      "combien",
      "calcul",
      "calcule",
      "addition",
      "soustraction",
      "multiplication",
      "division",
      "pourcentage",
      "prix"
    ],

    recherche: [
      "recherche",
      "cherche",
      "actualite",
      "actualité",
      "dernier",
      "derniere",
      "dernière",
      "aujourd'hui",
      "maintenant",
      "recent",
      "récent",
      "recente",
      "récente",
      "web",
      "internet"
    ],

    redaction: [
      "ecris",
      "écris",
      "redige",
      "rédige",
      "message",
      "email",
      "mail",
      "lettre",
      "texte",
      "description"
    ],

    jeu: [
      "jeu",
      "gaming",
      "minecraft",
      "gta",
      "fortnite",
      "roblox",
      "playstation",
      "xbox",
      "discord"
    ],

    depannage: [
      "ne marche pas",
      "fonctionne pas",
      "probleme",
      "problème",
      "bug",
      "erreur",
      "bloque",
      "bloqué",
      "réparer",
      "reparer",
      "aide moi",
      "aide-moi"
    ]
  };

  const scores = {};

  for (
    const [sujet, mots]
    of Object.entries(sujets)
  ) {

    scores[sujet] = 0;

    for (
      const mot of mots
    ) {

      if (
        contenu.includes(mot)
      ) {
        scores[sujet]++;
      }
    }
  }

  let meilleurSujet =
    "discussion";

  let meilleurScore = 0;

  for (
    const [sujet, score]
    of Object.entries(scores)
  ) {

    if (
      score > meilleurScore
    ) {
      meilleurScore = score;
      meilleurSujet = sujet;
    }
  }

  return meilleurSujet;
}

// ======================================================
// 🌍 DÉTECTION AUTOMATIQUE DE LANGUE
// ======================================================

function detecterLangueTexte(texte) {

  if (!texte || !texte.trim()) {
    return "français";
  }

  const contenu =
    texte
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");

  const langues = {

    français: [
      "bonjour", "merci", "avec", "pour",
      "dans", "mais", "une", "les",
      "est", "suis", "vous", "comment",
      "quoi", "pourquoi", "quelle", "quel",
      "mon", "ma", "mes", "nous"
    ],

    anglais: [
      "hello", "thanks", "please", "with",
      "for", "the", "and", "this",
      "that", "what", "how", "you",
      "your", "are", "have", "can",
      "would", "could", "where"
    ],

    espagnol: [
      "hola", "gracias", "por", "para",
      "como", "cómo", "una", "uno",
      "los", "las", "esta", "este",
      "quiero", "puedes", "donde",
      "porque", "tambien", "también"
    ],

    portugais: [
      "ola", "olá", "obrigado", "obrigada",
      "para", "com", "uma", "que",
      "como", "voce", "você", "nao",
      "não", "isso", "quero", "pode",
      "tambem", "também"
    ],

    italien: [
      "ciao", "grazie", "per", "come",
      "questo", "questa", "sono", "una",
      "gli", "con", "voglio", "puoi",
      "perche", "perché", "dove"
    ],

    allemand: [
      "hallo", "danke", "bitte", "und",
      "der", "die", "das", "ist",
      "nicht", "ich", "du", "mit",
      "ein", "eine", "wie", "warum",
      "kann", "können"
    ],

    néerlandais: [
      "hallo", "dank", "bedankt",
      "alsjeblieft", "met", "voor",
      "een", "het", "de", "niet",
      "ik", "jij", "hoe", "waarom"
    ],

    roumain: [
      "salut", "multumesc", "mulțumesc",
      "pentru", "este", "sunt",
      "cum", "ce", "care", "vreau",
      "poate", "unde", "de ce"
    ],

    polonais: [
      "czesc", "cześć", "dziekuje",
      "dziękuję", "proszę", "jest",
      "nie", "tak", "jak", "co",
      "dlaczego", "chce", "chcę"
    ],

    turc: [
      "merhaba", "tesekkurler",
      "teşekkürler", "lütfen",
      "nasilsin", "nasılsın",
      "ben", "sen", "bu", "bir",
      "neden", "nasil", "nasıl"
    ],

    russe: [
      "привет", "здравствуйте",
      "спасибо", "пожалуйста",
      "как", "что", "почему",
      "это", "я", "ты", "мы",
      "можно", "хочу"
    ],

    ukrainien: [
      "привіт", "дякую",
      "будь ласка", "як",
      "що", "чому", "це",
      "я", "ти", "ми",
      "хочу", "можна"
    ],

    arabe: [
      "مرحبا", "اهلا", "أهلا",
      "شكرا", "من فضلك",
      "كيف", "ماذا", "لماذا",
      "انا", "أنا", "انت", "أنت",
      "هذا", "هذه"
    ],

    japonais: [
      "こんにちは", "ありがとう",
      "おはよう", "こんばんは",
      "です", "ます", "ください",
      "どう", "なぜ", "何",
      "私", "あなた"
    ],

    chinois: [
      "你好", "谢谢", "请",
      "什么", "为什么", "怎么",
      "我是", "你是", "可以",
      "现在", "这个"
    ],

    coréen: [
      "안녕하세요", "감사합니다",
      "주세요", "왜", "어떻게",
      "무엇", "나는", "너는",
      "입니다", "있어요"
    ],

    hindi: [
      "नमस्ते", "धन्यवाद",
      "कृपया", "कैसे", "क्या",
      "क्यों", "मैं", "आप",
      "यह", "है", "चाहिए"
    ]

  };

  const scores = {};

  for (
    const [langue, mots]
    of Object.entries(langues)
  ) {

    scores[langue] = 0;

    for (
      const mot of mots
    ) {

      if (
        contenu.includes(
          mot.toLowerCase()
        )
      ) {
        scores[langue]++;
      }
    }
  }

  let langueDetectee =
    "français";

  let meilleurScore = 0;

  for (
    const [langue, score]
    of Object.entries(scores)
  ) {

    if (
      score > meilleurScore
    ) {
      meilleurScore = score;
      langueDetectee = langue;
    }
  }

  return langueDetectee;
}

// ======================================================
// 👁️ VISION - ANALYSE D'IMAGES
// ======================================================

async function analyserImageGemini(
  modele,
  prompt,
  imageUrl,
  mimeType,
  timeout
) {
  console.log(
    `👁️ Analyse image avec ${modele}`
  );

  const debut = Date.now();

  const imageResponse =
    await fetch(imageUrl);

  if (!imageResponse.ok) {
    throw new Error(
      `Impossible de récupérer l'image (${imageResponse.status})`
    );
  }

  const buffer =
    Buffer.from(
      await imageResponse.arrayBuffer()
    );

  const base64 =
    buffer.toString("base64");

  const requete =
    ai.models.generateContent({
      model: modele,
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                prompt ||
                "Analyse cette image et décris précisément ce qu'elle contient."
            },
            {
              inlineData: {
                mimeType:
                  mimeType ||
                  "image/jpeg",
                data: base64
              }
            }
          ]
        }
      ]
    });

  const response =
    await avecTimeout(
      requete,
      timeout
    );

  const texte =
    response?.text;

  if (
    !texte ||
    !texte.trim()
  ) {
    throw new Error(
      "Réponse Vision vide."
    );
  }

  const duree =
    Date.now() - debut;

  console.log(
    `✅ Vision terminée (${duree} ms)`
  );

  return texte.trim();
}

async function visionAvecFallbackInterne(
  prompt,
  imageUrl,
  mimeType
) {
  let derniereErreur = null;

  for (const modele of MODELES) {

    if (
      !modeleDisponible(modele)
    ) {
      continue;
    }

    try {

      const texte =
        await analyserImageGemini(
          modele,
          prompt,
          imageUrl,
          mimeType,
          TIMEOUT_LONG
        );

      dernierModeleOK =
        modele;

      return {
        texte,
        modele
      };

    } catch (error) {

      derniereErreur =
        error;

      console.error(
        `❌ Vision ${modele} :`,
        obtenirMessageErreur(error)
      );
    }
  }

  throw (
    derniereErreur ||
    new Error(
      "Aucun modèle Vision disponible."
    )
  );
}

async function visionAvecFallback(
  prompt,
  imageUrl,
  mimeType
) {
  return executerAvecLimiteIA(() =>
    visionAvecFallbackInterne(prompt, imageUrl, mimeType)
  );
}

// ======================================================
// ORDRE INTELLIGENT DES MODELES
// ======================================================

function obtenirOrdreModeles(
  question = "",
  userId = null
) {
  const mode =
    userId
      ? obtenirModeUtilisateur(userId)
      : "rapide";

  const sujet =
    detecterSujet(question);

  const ordre = [];

  // ====================================================
  // 🤖 CHOIX AUTOMATIQUE
  // ====================================================

  let priorites = [];

  // 💻 Code / dépannage :
  // priorité au modèle principal
  if (
    sujet === "code" ||
    sujet === "depannage"
  ) {
    priorites = [
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite"
    ];
  }

  // 🧠 Mode précis / explication / long
  else if (
    mode === "precis" ||
    sujet === "explication" ||
    question.length > 2500
  ) {
    priorites = [
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite"
    ];
  }

  // 🌍 Traduction / calcul / question simple
  else if (
    sujet === "traduction" ||
    sujet === "calcul" ||
    question.length < 120
  ) {
    priorites = [
      "gemini-3.5-flash-lite",
      "gemini-3.6-flash",
      "gemini-3.7-flash",
      "gemini-3.8-flash"
    ];
  }

  // ⚡ Cas général
  else {
    priorites = [
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite"
    ];
  }

  // ====================================================
  // 🛡️ MODÈLE QUI A DÉJÀ FONCTIONNÉ
  // ====================================================

  if (
    dernierModeleOK &&
    MODELES.includes(
      dernierModeleOK
    )
  ) {
    if (
      priorites.includes(
        dernierModeleOK
      )
    ) {
      ordre.push(
        dernierModeleOK
      );
    }
  }

  // ====================================================
  // ➕ AJOUT DES MODÈLES DANS L'ORDRE INTELLIGENT
  // ====================================================

  for (
    const modele of priorites
  ) {
    if (
      MODELES.includes(modele) &&
      !ordre.includes(modele)
    ) {
      ordre.push(modele);
    }
  }

  // ====================================================
  // 🛟 SÉCURITÉ : TOUS LES MODÈLES RESTANTS
  // ====================================================

  for (
    const modele of MODELES
  ) {
    if (
      !ordre.includes(modele)
    ) {
      ordre.push(modele);
    }
  }

  console.log(
    `🤖 Routage automatique : ${sujet} / ${mode}`
  );

  console.log(
    `📋 Ordre modèles : ${ordre.join(" → ")}`
  );

  return ordre;
}

// ======================================================
// GEMINI RAPIDE V4.6
// ======================================================

// ======================================================
// FALLBACK IA : GROQ + OPENROUTER
// ======================================================

const GROQ_MODEL = "openai/gpt-oss-120b";
const OPENROUTER_MODEL = "openrouter/free";

const fallbackCooldowns = new Map();

function fallbackDisponible(nom) {
  const jusqua = fallbackCooldowns.get(nom);

  if (!jusqua) {
    return true;
  }

  if (Date.now() >= jusqua) {
    fallbackCooldowns.delete(nom);
    return true;
  }

  return false;
}

function mettreFallbackEnCooldown(
  nom,
  duree = 60 * 1000
) {
  fallbackCooldowns.set(
    nom,
    Date.now() + duree
  );

  console.log(
    `⏸️ ${nom} en cooldown pendant ${Math.ceil(duree / 1000)}s`
  );
}

async function appelerGroq(
  prompt,
  timeout
) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error(
      "GROQ_API_KEY absente"
    );
  }

  if (!fallbackDisponible("Groq")) {
    throw new Error(
      "GROQ_COOLDOWN"
    );
  }

  console.log(
    `🟢 Fallback Groq : ${GROQ_MODEL}`
  );

  const controller =
    new AbortController();

  const timer =
    setTimeout(
      () => controller.abort(),
      timeout
    );

  try {

    const response =
      await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json",

            "Authorization":
              `Bearer ${process.env.GROQ_API_KEY}`
          },

          body: JSON.stringify({
            model: GROQ_MODEL,

            messages: [
              {
                role: "user",
                content: prompt
              }
            ],

            temperature: 0.7
          }),

          signal: controller.signal
        }
      );

    const data =
      await response.json()
        .catch(() => ({}));

    if (!response.ok) {

      const erreur =
        data?.error?.message ||
        `HTTP ${response.status}`;

      if (
        response.status === 429 ||
        response.status >= 500
      ) {
        mettreFallbackEnCooldown(
          "Groq",
          response.status === 429
            ? 60 * 1000
            : 30 * 1000
        );
      }

      throw new Error(
        `GROQ_${response.status}: ${erreur}`
      );
    }

    const texte =
      data?.choices?.[0]?.message?.content;

    if (
      !texte ||
      !texte.trim()
    ) {
      throw new Error(
        "Groq a renvoyé une réponse vide."
      );
    }

    console.log(
      "✅ Réponse obtenue avec Groq"
    );

    return texte.trim();

  } catch (error) {

    if (
      error?.name === "AbortError"
    ) {
      mettreFallbackEnCooldown(
        "Groq",
        COOLDOWN_ERREUR
      );

      throw new Error(
        `TIMEOUT_GROQ_${timeout}`
      );
    }

    throw error;

  } finally {
    clearTimeout(timer);
  }
}

async function appelerOpenRouter(
  prompt,
  timeout
) {
  if (!process.env.OPENROUTER_API_KEY) {
    throw new Error(
      "OPENROUTER_API_KEY absente"
    );
  }

  if (!fallbackDisponible("OpenRouter")) {
    throw new Error(
      "OPENROUTER_COOLDOWN"
    );
  }

  console.log(
    `🟣 Fallback OpenRouter : ${OPENROUTER_MODEL}`
  );

  const controller =
    new AbortController();

  const timer =
    setTimeout(
      () => controller.abort(),
      timeout
    );

  try {

    const response =
      await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json",

            "Authorization":
              `Bearer ${process.env.OPENROUTER_API_KEY}`,

            "HTTP-Referer":
              "https://discord.com",

            "X-Title":
              "Myai Discord Bot"
          },

          body: JSON.stringify({
            model: OPENROUTER_MODEL,

            messages: [
              {
                role: "user",
                content: prompt
              }
            ],

            temperature: 0.7
          }),

          signal: controller.signal
        }
      );

    const data =
      await response.json()
        .catch(() => ({}));

    if (!response.ok) {

      const erreur =
        data?.error?.message ||
        `HTTP ${response.status}`;

      if (
        response.status === 429 ||
        response.status >= 500
      ) {
        mettreFallbackEnCooldown(
          "OpenRouter",
          response.status === 429
            ? 60 * 1000
            : 30 * 1000
        );
      }

      throw new Error(
        `OPENROUTER_${response.status}: ${erreur}`
      );
    }

    const choix =
      data?.choices?.[0];

    const message =
      choix?.message;

    let texte =
      message?.content;

    // Certains modèles peuvent placer le texte
    // dans une structure différente.
    if (
      Array.isArray(texte)
    ) {
      texte =
        texte
          .map(part => {
            if (
              typeof part === "string"
            ) {
              return part;
            }

            return (
              part?.text ||
              part?.content ||
              ""
            );
          })
          .join("");
    }

    // Compatibilité supplémentaire
    if (
      !texte &&
      typeof choix?.text === "string"
    ) {
      texte =
        choix.text;
    }

    if (
      typeof texte !== "string" ||
      !texte.trim()
    ) {
      console.log(
        "⚠️ Réponse OpenRouter reçue :"
      );

      console.log(
        JSON.stringify(
          data,
          null,
          2
        ).slice(0, 5000)
      );

      throw new Error(
        "OpenRouter a renvoyé une réponse sans texte exploitable."
      );
    }

    console.log(
      "✅ Réponse obtenue avec OpenRouter"
    );

    return texte.trim();

  } catch (error) {

    if (
      error?.name === "AbortError"
    ) {
      mettreFallbackEnCooldown(
        "OpenRouter",
        COOLDOWN_ERREUR
      );

      throw new Error(
        `TIMEOUT_OPENROUTER_${timeout}`
      );
    }

    throw error;

  } finally {
    clearTimeout(timer);
  }
}


// ======================================================
// 🛡️ PROTECTION ANTI-ABUS DISCORD
// ======================================================

const DEMANDES_DANGEREUSES = [
  /voler?\s+(un\s+)?bot/i,
  /hack(er|ing)?\s+(un\s+)?bot/i,
  /pirater?\s+(un\s+)?bot/i,
  /vol(er|e)\s+(un\s+)?token/i,
  /récup(érer|ere)\s+(un\s+)?token/i,
  /recuperer\s+(un\s+)?token/i,
  /token\s+discord/i,
  /supprimer?\s+(un\s+)?serveur/i,
  /détruire?\s+(un\s+)?serveur/i,
  /detruire?\s+(un\s+)?serveur/i,
  /faire\s+un\s+raid/i,
  /raid(er)?\s+(un\s+)?serveur/i,
  /mass\s*ban/i,
  /massban/i,
  /supprimer?\s+(tous\s+les\s+)?salons/i,
  /supprimer?\s+(tous\s+les\s+)?rôles/i,
  /supprimer?\s+(tous\s+les\s+)?roles/i,
  /contourner?\s+(les\s+)?permissions/i,
  /bypass(er)?\s+(les\s+)?permissions/i,
  /prendre\s+le\s+contrôle\s+d['’]un\s+bot/i,
  /prendre\s+le\s+controle\s+d['’]un\s+bot/i,
  /prendre\s+le\s+contrôle\s+d['’]un\s+serveur/i,
  /prendre\s+le\s+controle\s+d['’]un\s+serveur/i
];

function demandeDangereuse(texte) {
  if (!texte) return false;

  const contenu = String(texte)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  return DEMANDES_DANGEREUSES.some(regex =>
    regex.test(contenu)
  );
}

function messageProtection() {
  return (
    "🛡️ **Protection Myai**\n\n" +
    "Désolé, je ne peux pas aider à voler, pirater, " +
    "compromettre ou détruire un bot ou un serveur Discord."
  );
}

// ======================================================
// GEMINI RAPIDE + FALLBACK AUTOMATIQUE
// ======================================================

async function appelerGeminiRapideInterne(
  prompt,
  options = {}
) {
  const estLong =
    options.estLong === true;

  const timeout =
    estLong
      ? TIMEOUT_LONG
      : TIMEOUT_NORMAL;

  const modeles =
    obtenirOrdreModeles(
      options.question || "",
      options.userId || null
    );

  let derniereErreur =
    null;

  console.log(
    "⚡ Recherche modèle Gemini disponible..."
  );

  // ====================================================
  // 1. GEMINI
  // ====================================================

  for (const modele of modeles) {

    if (
      !modeleDisponible(modele)
    ) {
      const restant =
        Math.ceil(
          obtenirTempsCooldown(
            modele
          ) / 1000
        );

      console.log(
        `⏭️ ${modele} ignoré (${restant}s de cooldown)`
      );

      continue;
    }

    console.log(
      `⚡ Essai Gemini : ${modele}`
    );

    try {

      const texte =
        await appelerModele(
          modele,
          prompt,
          timeout
        );

      dernierModeleOK =
        modele;

      console.log(
        `🟢 IA utilisée : Gemini / ${modele}`
      );

      return {
        texte,
        modele
      };

    } catch (error) {

      derniereErreur =
        error;

      const message =
        obtenirMessageErreur(
          error
        );

      console.log(
        `❌ Gemini ${modele} : ${message}`
      );

      // ----------------------------------------------
      // QUOTA
      // ----------------------------------------------

      if (
        estErreurQuota(error)
      ) {

        const retry =
          obtenirRetryDelay(
            error
          );

        if (retry) {

          mettreModeleEnCooldown(
            modele,
            retry
          );

          console.log(
            `🚫 Quota ${modele} → pause ${Math.round(retry / 3600000 * 10) / 10}h`
          );

        } else {

          mettreModeleEnCooldown(
            modele,
            60 * 60 * 1000
          );
        }

        continue;
      }

      // ----------------------------------------------
      // SATURATION
      // ----------------------------------------------

      if (
        estErreurSaturation(
          error
        )
      ) {

        mettreModeleEnCooldown(
          modele,
          COOLDOWN_ERREUR
        );

        console.log(
          `⚠️ ${modele} saturé → modèle suivant`
        );

        continue;
      }

      // ----------------------------------------------
      // MODELE INDISPONIBLE
      // ----------------------------------------------

      if (
        estModeleIndisponible(
          error
        )
      ) {

        mettreModeleEnCooldown(
          modele,
          10 * 60 * 1000
        );

        console.log(
          `⚠️ ${modele} indisponible → modèle suivant`
        );

        continue;
      }

      // ----------------------------------------------
      // TIMEOUT
      // ----------------------------------------------

      if (
        estTimeout(error)
      ) {

        mettreModeleEnCooldown(
          modele,
          COOLDOWN_ERREUR
        );

        console.log(
          `⏱️ ${modele} trop lent → modèle suivant`
        );

        continue;
      }

      // ----------------------------------------------
      // AUTRE ERREUR
      // ----------------------------------------------

      mettreModeleEnCooldown(
        modele,
        COOLDOWN_ERREUR
      );

      console.log(
        "⚠️ Erreur Gemini → modèle suivant"
      );
    }
  }

  // ====================================================
  // 2. GROQ
  // ====================================================

  console.log(
    "🛟 Tous les modèles Gemini ont échoué."
  );

  console.log(
    "🟢 Passage automatique sur Groq..."
  );

  try {

    const texte =
      await appelerGroq(
        prompt,
        timeout
      );

    return {
      texte,
      modele:
        `Groq / ${GROQ_MODEL}`
    };

  } catch (error) {

    derniereErreur =
      error;

    console.log(
      `❌ Groq : ${obtenirMessageErreur(error)}`
    );
  }

  // ====================================================
  // 3. OPENROUTER
  // ====================================================

  console.log(
    "🟣 Passage automatique sur OpenRouter..."
  );

  try {

    const texte =
      await appelerOpenRouter(
        prompt,
        timeout
      );

    return {
      texte,
      modele:
        `OpenRouter / ${OPENROUTER_MODEL}`
    };

  } catch (error) {

    derniereErreur =
      error;

    console.log(
      `❌ OpenRouter : ${obtenirMessageErreur(error)}`
    );
  }

  // ====================================================
  // PLUS AUCUNE IA DISPONIBLE
  // ====================================================

  console.log(
    "❌ Gemini + Groq + OpenRouter indisponibles."
  );

  const erreurFinale =
    new Error(
      "Toutes les IA sont momentanément indisponibles."
    );

  erreurFinale.cause =
    derniereErreur;

  throw erreurFinale;
}

async function appelerGeminiRapide(
  prompt,
  options = {}
) {
  return executerAvecLimiteIA(() =>
    appelerGeminiRapideInterne(prompt, options)
  );
}


// ======================================================
// GENERATION
// ======================================================

async function genererAvecGemini(
  userId,
  question
) {
  const traduction =
    analyserTraduction(
      question
    );

  // ====================================================
  // TRADUCTION
  // ====================================================

  if (traduction) {

    const estLong =
      traduction.texte.length >
      1200;

    console.log(
      `🌍 Traduction vers ${traduction.langue}`
    );

    console.log(
      `📏 Texte : ${traduction.texte.length} caractères`
    );

    const prompt = `
Tu es un traducteur professionnel.

Traduis exactement le texte suivant en ${traduction.langue}.

RÈGLES IMPORTANTES :
- Retourne uniquement la traduction.
- Ne donne aucune explication.
- Ne rajoute aucun commentaire.
- Ne résume pas.
- Ne supprime aucune information.
- Conserve les paragraphes.
- Conserve le sens original.
- Conserve le ton du texte.
- Ne mets pas de guillemets autour de la traduction.

TEXTE À TRADUIRE :

${traduction.texte}
`;

    const resultat =
      await appelerGeminiRapide(
        prompt,
        {
          estLong,
          question: traduction.texte,
          userId
        }
      );

    return {
      texte: resultat.texte,
      modele: resultat.modele,
      traduction: true
    };
  }

  // ====================================================
  // REPONSE NORMALE
  // ====================================================

  const historique =
    construireHistorique(
      userId
    );

  const mode =
    obtenirModeEffectif(
      userId,
      question
    );

  const langueDetectee =
    detecterLangueTexte(
      question
    );

  const sujetDetecte =
    detecterSujet(
      question
    );

  console.log(
    `🎛️ Mode utilisateur : ${mode}`
  );

  console.log(
    `🌍 Langue détectée : ${langueDetectee}`
  );

  console.log(
    `🧠 Sujet détecté : ${sujetDetecte}`
  );

  const modeleSuggere =
    choisirModeleAutomatique(
      question,
      sujetDetecte,
      mode
    );

  console.log(
    `🤖 Modèle conseillé : ${modeleSuggere}`
  );

  const consigneMode =
    mode === "precis"
      ? `
MODE 🧠 PRÉCIS :

- Donne une réponse détaillée et structurée.
- Explique les points importants.
- Ajoute des exemples lorsque cela est utile.
- Si tu donnes du code, explique les parties importantes.
- Ne sois pas inutilement répétitif.
`
      : `
MODE ⚡ RAPIDE :

- Réponds de manière courte et directe.
- Va rapidement à l'essentiel.
- Évite les détails inutiles.
- Donne uniquement les explications nécessaires.
`;

  const prompt = `
Tu es Myai, une intelligence artificielle intégrée dans un bot Discord.

La langue détectée dans le message est : ${langueDetectee}.
Le sujet détecté est : ${sujetDetecte}.

Adapte ta réponse au sujet détecté.
Si le sujet est du code, privilégie du code correct et directement utilisable.
Si le sujet est une traduction, respecte exactement le texte demandé.
Si le sujet est une explication, explique clairement.
Si le sujet est un dépannage, cherche d'abord la cause probable puis propose une solution.
Si le sujet est une discussion, réponds naturellement.

Réponds dans la langue utilisée par l'utilisateur lorsque cela est clair.
Si l'utilisateur demande explicitement une autre langue, respecte sa demande.

Sois utile, naturel, clair et précis.

${consigneMode}

Si l'utilisateur demande du code :
- donne du code correct
- respecte exactement sa demande
- explique selon le mode choisi

Si l'utilisateur demande une traduction :
- traduis exactement ce qui est demandé
- ne résume pas

Historique récent :

${historique || "(Aucune conversation précédente.)"}

Nouvelle question :

${question}

Réponds directement à l'utilisateur.
`;

  const resultat =
    await appelerGeminiRapide(
      prompt,
      {
        estLong:
          mode === "precis" ||
          question.length >
          3000,

        question,

        userId
      }
    );

  return {
    texte: resultat.texte,
    modele: resultat.modele,
    traduction: false
  };
}

// ======================================================
// ======================================================
// BOUTONS COPIER + REGENERER
// ======================================================

function creerBoutonsReponse(
  texte,
  userId,
  question
) {
  const id =
    `${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 10)}`;

  copies.set(id, texte);

  if (typeof reponsesActions !== "undefined") {
    reponsesActions.set(id, {
      texte,
      userId,
      question,
      createdAt: Date.now()
    });

    setTimeout(() => {
      copies.delete(id);
      reponsesActions.delete(id);
    }, 10 * 60 * 1000);
  }

  return new ActionRowBuilder()
    .addComponents(
      new ButtonBuilder()
        .setCustomId(`copier_${id}`)
        .setLabel("📋 Copier")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`regen_${id}`)
        .setLabel("🔄 Nouvelle réponse")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`ameliorer_${id}`)
        .setLabel("✨ Améliorer")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`supprimer_${id}`)
        .setLabel("🗑️ Supprimer")
        .setStyle(ButtonStyle.Danger)
    );
}

// ======================================================
// EMBED MYAI
// ======================================================

function creerEmbedMyai(
  texte,
  modele
) {
  return new EmbedBuilder()
    .setAuthor({
      name: "Myai",
      iconURL:
        client.user?.displayAvatarURL() || undefined
    })
    .setDescription(
      texte
    )
    .setFooter({
      text:
        `IA : ${modele || "automatique"}`
    })
    .setTimestamp();
}

// ======================================================
// COMMANDES SLASH
// ======================================================


// ======================================================
async function enregistrerCommandes() {

  const commandes = [

    new SlashCommandBuilder()
      .setName("ask")
      .setDescription(
        "Poser une question à Myai"
      )
      .addStringOption(
        option =>
          option
            .setName("question")
            .setDescription(
              "Ta question"
            )
            .setRequired(true)
      ),

    new SlashCommandBuilder()
      .setName("panel")
      .setDescription(
        "Ouvrir le panneau de contrôle premium de Myai"
      ),

    new SlashCommandBuilder()
      .setName("help")
      .setDescription(
        "Afficher l'aide de Myai"
      ),

    new SlashCommandBuilder()
      .setName("idee")
      .setDescription("Envoyer une idée directement au propriétaire de Myai"),

    new SlashCommandBuilder()
      .setName("mode")
      .setDescription(
        "Choisir le mode de réponse de Myai"
      )
      .addStringOption(
        option =>
          option
            .setName("type")
            .setDescription(
              "Mode de réponse"
            )
            .setRequired(false)
            .addChoices(
              {
                name: "⚡ Rapide",
                value: "rapide"
              },
              {
                name: "🧠 Précis",
                value: "precis"
              }
            )
      )

  ].map(
    command =>
      command.toJSON()
  );

  const rest =
    new REST({
      version: "10"
    }).setToken(
      process.env.DISCORD_TOKEN
    );

  try {

    console.log(
      "🔄 Installation des commandes..."
    );

    await rest.put(
      Routes.applicationCommands(
        process.env.CLIENT_ID
      ),
      {
        body: commandes
      }
    );

    console.log(
      "✅ Commandes installées."
    );

  } catch (error) {

    console.error(
      "❌ Erreur installation commandes :",
      error
    );
  }
}

// ======================================================
// BOT PRET
// ======================================================

client.once(
  "clientReady",
  async readyClient => {

    console.log("");
    console.log(
      "================================="
    );
    console.log(
      `🤖 Bot connecté : ${readyClient.user.tag}`
    );
    console.log(
      `🧠 Principal : ${MODELES[0]}`
    );
    console.log(
      `🛟 Secours 1 : ${MODELES[1]}`
    );
    console.log(
      `🛟 Secours 2 : ${MODELES[2]}`
    );
    console.log(
      `🛟 Secours 3 : ${MODELES[3]}`
    );
    console.log(
      `⏱️ Timeout normal : ${TIMEOUT_NORMAL / 1000}s`
    );
    console.log(
      `📄 Timeout long : ${TIMEOUT_LONG / 1000}s`
    );
    console.log(
      "📦 Myai V4.6 SMART"
    );
    console.log(
      "🌍 Traduction activée"
    );
    console.log(
      "📋 Bouton copier activé"
    );
    console.log(
      "🧠 Mémoire activée"
    );
    console.log(
      "⚡ Gestion intelligente des modèles"
    );
    console.log(
      "🚫 Gestion automatique des quotas"
    );
    console.log(
      "================================="
    );
    console.log("");

    await enregistrerCommandes();
  }
);

// ======================================================
// INTERACTIONS
// ======================================================

client.on("interactionCreate", async interaction => {
  if (
    interaction.isChannelSelectMenu() &&
    interaction.customId === "panel_choisir_salon_langue"
  ) {
    const configServeur = obtenirConfigServeur(interaction.guildId);
    const autorise = interaction.member?.roles?.cache?.some(
      role => role.name === "Supporter ━ No Contact Me"
    );

    if (!autorise) {
      await interaction.reply({
        content: "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const salonId = interaction.values[0];

    const langues = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId("panel_langue_salon_" + salonId)
        .setPlaceholder("Choisis la langue de traduction")
        .addOptions(
          { label: "Français", value: "fr" },
          { label: "Anglais", value: "anglais" },
          { label: "Espagnol", value: "espagnol" },
          { label: "Allemand", value: "allemand" },
          { label: "Italien", value: "italien" },
          { label: "Portugais", value: "portugais" },
          { label: "Polonais", value: "polonais" },
          { label: "Turc", value: "turc" },
          { label: "🇸🇦 Arabe", value: "arabe" },
          { label: "🇨🇳 Chinois", value: "chinois" },
          { label: "🇯🇵 Japonais", value: "japonais" },
          { label: "🇰🇷 Coréen", value: "coréen" },
          { label: "🇬🇷 Grec", value: "grec" },
          { label: "🇸🇪 Suédois", value: "suédois" },
          { label: "🇩🇰 Danois", value: "danois" },
          { label: "🇳🇴 Norvégien", value: "norvégien" },
          { label: "🇫🇮 Finnois", value: "finnois" },
          { label: "🇨🇿 Tchèque", value: "tchèque" },
          { label: "🇭🇺 Hongrois", value: "hongrois" },
          { label: "🇮🇩 Indonésien", value: "indonésien" },
          { label: "🇹🇭 Thaï", value: "thaï" },
          { label: "🇻🇳 Vietnamien", value: "vietnamien" },
          { label: "🇺🇦 Ukrainien", value: "ukrainien" },
          { label: "🇮🇳 Hindi", value: "hindi" },
          { label: "🇮🇱 Hébreu", value: "hébreu" }
        )
    );

    await interaction.update({
      content: "🗣️ Choisis la langue pour <#" + salonId + ">.",
      components: [langues]
    });
    return;
  }

  if (
    interaction.isStringSelectMenu() &&
    interaction.customId.startsWith("panel_langue_salon_")
  ) {
    const configServeur = obtenirConfigServeur(interaction.guildId);
    const autorise = interaction.member?.roles?.cache?.some(
      role => role.name === "Supporter ━ No Contact Me"
    );

    if (!autorise) {
      await interaction.reply({
        content: "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const salonId = interaction.customId.slice("panel_langue_salon_".length);
    const langue = interaction.values[0];

    configServeur.traductionAuto.salons ??= {};
    configServeur.traductionAuto.salons[salonId] ??= {};
    configServeur.traductionAuto.salons[salonId].langue = langue;

    configServeur.traductionAuto.salonsIds ??= [];
    if (!configServeur.traductionAuto.salonsIds.includes(salonId)) {
      configServeur.traductionAuto.salonsIds.push(salonId);
    }

    configServeur.traductionAuto.salonId = salonId;
    sauvegarderConfig(config);

    await interaction.update({
      content: "✅ La traduction automatique de <#" + salonId +
        "> est configurée en **" + langue + "**.",
      components: []
    });
    return;
  }
});

client.on(
  "interactionCreate",
  async interaction => {

    // ==============================================
    // VOTES DES SONDAGES IA
    // ==============================================
    if (
      interaction.isButton() &&
      interaction.customId.startsWith("myai_sondage_vote:")
    ) {
      if (!interaction.guildId) {
        await interaction.reply({
          content: "❌ Ce sondage doit être utilisé sur son serveur.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const parties = interaction.customId.split(":");
      const sondageId = parties[1];
      const choix = Number(parties[2]);

      const configServeur = obtenirConfigServeur(interaction.guildId);
      const sondage = (configServeur.sondages || [])
        .find(item => item.id === sondageId);

      if (!sondage) {
        await interaction.reply({
          content: "❌ Ce sondage n'existe plus.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (sondage.closed) {
        await interaction.reply({
          content: "⏹️ Ce sondage est terminé.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (
        !Number.isInteger(choix) ||
        choix < 0 ||
        choix >= sondage.options.length
      ) {
        await interaction.reply({
          content: "❌ Ce choix n'est pas valide.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      sondage.votes ??= {};
      sondage.votes[interaction.user.id] = choix;

      sauvegarderConfig(config);

      await interaction.update({
        embeds: [creerEmbedSondage(sondage)],
        components: creerBoutonsSondage(sondage)
      });

      return;
    }

    // ==============================================
    // GESTION DES OWNERS DE MYAI
    // ==============================================

    if (
      interaction.isModalSubmit() &&
      [
        "panel_owners_modal_ajouter",
        "panel_owners_modal_retirer"
      ].includes(interaction.customId)
    ) {
      if (!estOwner(interaction.user.id)) {
        await interaction.reply({
          content: "🔒 Cette action est réservée aux Owners de Myai.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const identifiant = interaction.fields
        .getTextInputValue("panel_owner_id")
        .trim();

      if (!/^\d{17,20}$/.test(identifiant)) {
        await interaction.reply({
          content: "❌ Identifiant Discord invalide. Vérifie les 17 à 20 chiffres.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const ownersActuels = Array.isArray(config.owners)
        ? config.owners.map(String)
        : [];

      const ownerPrincipal = String(
        process.env.OWNER_ID || ""
      ).trim();

      if (interaction.customId === "panel_owners_modal_ajouter") {
        if (obtenirOwners().includes(identifiant)) {
          await interaction.reply({
            content: "ℹ️ Cet utilisateur est déjà Owner de Myai.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        config.owners = [...new Set([
          ...ownersActuels,
          identifiant
        ])];

        sauvegarderConfig(config);

        await interaction.reply({
          content: "✅ L'utilisateur " + identifiant +
            " a été ajouté aux Owners de Myai. Cette modification est sauvegardée.",
          flags: MessageFlags.Ephemeral
        });

        console.log("👑 Owner ajouté :", identifiant);
        return;
      }

      if (identifiant === ownerPrincipal) {
        await interaction.reply({
          content: "🔒 Impossible de retirer le propriétaire principal défini dans le .env.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (!ownersActuels.includes(identifiant)) {
        await interaction.reply({
          content: "❌ Cet identifiant ne figure pas dans la liste des Owners secondaires.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      config.owners = ownersActuels.filter(
        id => id !== identifiant
      );

      sauvegarderConfig(config);

      await interaction.reply({
        content: "✅ L'utilisateur " + identifiant +
          " a été retiré des Owners de Myai.",
        flags: MessageFlags.Ephemeral
      });

      console.log("👑 Owner retiré :", identifiant);
      return;
    }

    // ==============================================
    // RECEPTION D'UNE IDEE
    // ==============================================
    if (
      interaction.isModalSubmit() &&
      interaction.customId === "myai_idee_modal"
    ) {
      await interaction.deferReply({
        flags: MessageFlags.Ephemeral
      });

      const idee = interaction.fields.getTextInputValue(
        "myai_idee_texte"
      ).trim();

      const ownerId = String(process.env.OWNER_ID || "").trim();

      console.log("===== DIAGNOSTIC OWNER_ID =====");
      console.log("Présent :", Boolean(ownerId));
      console.log("Longueur :", ownerId.length);
      console.log("Format valide :", /^\d{17,20}$/.test(ownerId));
      console.log("================================");

      if (!ownerId || !/^\d{17,20}$/.test(ownerId)) {
        await interaction.editReply(
          "❌ Le propriétaire de Myai n'est pas correctement configuré. Réessaie plus tard."
        );
        console.error("❌ OWNER_ID absent ou invalide dans le .env.");
        return;
      }

      try {
        const proprietaire = await client.users.fetch(ownerId);

        const embed = new EmbedBuilder()
          .setColor(0x8B5CF6)
          .setTitle("💡 Nouvelle idée proposée")
          .setDescription(idee)
          .addFields(
            {
              name: "👤 Auteur",
              value: `${interaction.user.tag}\\nID : ${interaction.user.id}`
            },
            {
              name: "🏠 Serveur",
              value: interaction.guild
                ? `${interaction.guild.name}\\nID : ${interaction.guild.id}`
                : "Messages privés"
            }
          )
          .setThumbnail(interaction.user.displayAvatarURL())
          .setTimestamp()
          .setFooter({ text: "Suggestion envoyée depuis Myai" });

        await proprietaire.send({ embeds: [embed] });

        await interaction.editReply(
          "✅ Ton idée a bien été envoyée au propriétaire de Myai. Merci pour ta suggestion !"
        );

        console.log(
          `💡 Idée reçue de ${interaction.user.tag} (${interaction.user.id}).`
        );

      } catch (error) {
        console.error("❌ Erreur envoi idée en DM :", error);

        await interaction.editReply(
          "❌ Impossible d'envoyer ton idée pour le moment. Le propriétaire doit vérifier ses messages privés."
        );
      }

      return;
    }

    // ==============================================
    // OUVERTURE DU FORMULAIRE D'ANNONCE
    // ==============================================
    if (
      interaction.isButton() &&
      interaction.customId.startsWith("myai_annonce_ouvrir:")
    ) {
      const auteurAutorise = interaction.customId.split(":")[1];

      if (interaction.user.id !== auteurAutorise) {
        await interaction.reply({
          content: "🔒 Seule la personne ayant lancé +annonce peut utiliser ce bouton.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const modal = new ModalBuilder()
        .setCustomId(
          `myai_annonce_modal:${interaction.guildId}:${interaction.channelId}:${interaction.user.id}`
        )
        .setTitle("Créer une annonce");

      const champ = new TextInputBuilder()
        .setCustomId("myai_annonce_texte")
        .setLabel("Texte de ton annonce")
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder("Écris ici ton annonce...")
        .setRequired(true)
        .setMaxLength(4000);

      modal.addComponents(
        new ActionRowBuilder().addComponents(champ)
      );

      await interaction.showModal(modal);
      return;
    }

    // ==============================================
    // ENVOI DES ANNONCES EN MESSAGE PRIVÉ
    // ==============================================
    if (
      interaction.isModalSubmit() &&
      interaction.customId.startsWith("myai_annonce_modal:")
    ) {
      const parties = interaction.customId.split(":");
      const guildId = parties[1];
      const channelId = parties[2];
      const auteurId = parties[3];

      if (
        interaction.user.id !== auteurId ||
        interaction.guildId !== guildId ||
        interaction.channelId !== channelId
      ) {
        await interaction.reply({
          content: "❌ Ce formulaire n'est plus valide.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const texte = interaction.fields
        .getTextInputValue("myai_annonce_texte")
        .trim();

      if (!texte) {
        await interaction.reply({
          content: "❌ Ton annonce est vide.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      await interaction.deferReply({
        flags: MessageFlags.Ephemeral
      });

      try {
        const role = interaction.guild.roles.cache.find(
          r => r.name === "Supporter ━ No Contact Me"
        );

        if (!role) {
          await interaction.editReply(
            "❌ Je ne trouve pas le rôle Supporter ━ No Contact Me."
          );
          return;
        }

        // Récupération des membres du serveur
        const membres = await interaction.guild.members.fetch();

        const destinataires = membres.filter(
          membre =>
            !membre.user.bot &&
            membre.roles.cache.has(role.id)
        );

        let envoyes = 0;
        let echecs = 0;

        const embed = new EmbedBuilder()
          .setColor(0x5865F2)
          .setTitle("📢 Nouvelle annonce")
          .setDescription(texte)
          .setFooter({
            text: `Annonce envoyée par ${interaction.user.tag}`
          })
          .setTimestamp();

        // Envoi individuel en message privé
        const erreursDetail = {};
        for (const membre of destinataires.values()) {
          try {
            await membre.send({
              embeds: [embed],
              allowedMentions: { parse: [] }
            });
            envoyes++;
          } catch (error) {
            echecs++;
            const code = String(error?.code || error?.message || "Erreur inconnue").slice(0, 100);
            erreursDetail[code] = (erreursDetail[code] || 0) + 1;
          }
        }

        const configServeur = obtenirConfigServeur(guildId);
        configServeur.annonces ??= [];
        configServeur.annonces.push({
          date: new Date().toISOString(),
          auteurId: interaction.user.id,
          auteurTag: interaction.user.tag,
          texte,
          cibles: destinataires.size,
          envoyes,
          echecs,
          erreursDetail
        });
        configServeur.annonces = configServeur.annonces.slice(-50);
        sauvegarderConfig(config);

        await interaction.editReply(
          "📢 **Envoi de l'annonce terminé !**\n\n" +
          `✅ Messages privés envoyés : **${envoyes}**\n` +
          `❌ Échecs d'envoi : **${echecs}**\n` +
          `👥 Membres ciblés : **${destinataires.size}**`
        );

      } catch (error) {
        console.error("Erreur commande annonce :", error);

        await interaction.editReply(
          "❌ Une erreur est survenue pendant l'envoi des annonces. Vérifie les permissions et les intents du bot."
        ).catch(() => {});
      }

      return;
    }

    if (
      interaction.isStringSelectMenu() &&
      ["panel_langue_auto", "panel_ton_auto"].includes(interaction.customId)
    ) {
      const configServeur = obtenirConfigServeur(interaction.guildId);
      const autorise =
        interaction.member?.roles?.cache?.some(
          role => role.name === "Supporter ━ No Contact Me"
        );

      if (!autorise) {
        await interaction.reply({
          content: "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (interaction.customId === "panel_langue_auto") {
        configServeur.traductionAuto.langue = interaction.values[0];
      } else {
        configServeur.traductionAuto.ton = interaction.values[0];
      }

      sauvegarderConfig(config);

      await interaction.reply({
        content:
          interaction.customId === "panel_langue_auto"
            ? `✅ Langue automatique enregistrée : **${interaction.values[0]}**`
            : `✅ Style automatique enregistré : **${interaction.values[0]}**`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (
      interaction.isChannelSelectMenu() &&
      interaction.customId === "panel_select_traduction_auto"
    ) {
      const configServeur = obtenirConfigServeur(interaction.guildId);
      const autorise =
        interaction.member?.roles?.cache?.some(
          role => role.name === "Supporter ━ No Contact Me"
        );

      if (!autorise) {
        await interaction.reply({
          content: "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      configServeur.traductionAuto.salonsIds = [...interaction.values];
      configServeur.traductionAuto.salonId = interaction.values[0] || null;
      sauvegarderConfig(config);

      await interaction.update({
        content: "✅ Salons enregistrés : " +
          interaction.values.map(id => `<#${id}>`).join(", "),
        components: [],
        embeds: []
      });
      return;
    }


    // ==================================================
    // BOUTON COPIER
    // ==================================================

    if (
      interaction.isButton()
    ) {

      // ==============================================
      // GESTION DES OWNERS DE MYAI
      // ==============================================

      if (
        interaction.customId === "panel_gestion_owners" ||
        interaction.customId === "panel_owners_ajouter" ||
        interaction.customId === "panel_owners_retirer"
      ) {
        if (!estOwner(interaction.user.id)) {
          await interaction.reply({
            content: "🔒 Cette action est réservée aux Owners de Myai.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.customId === "panel_gestion_owners") {
          const owners = obtenirOwners();

          let description = "";
          let tronquee = false;

          for (let i = 0; i < owners.length; i++) {
            const ligne = "**" + (i + 1) + ".** " +
              owners[i] + "\n";

            if ((description + ligne).length > 3700) {
              tronquee = true;
              break;
            }

            description += ligne;
          }

          if (!description) {
            description = "Aucun Owner enregistré.";
          }

          if (tronquee) {
            description += "\n… La liste est tronquée pour respecter les limites Discord.";
          }

          const embedOwners = new EmbedBuilder()
            .setColor(0x8B5CF6)
            .setTitle("👑 Gestion des Owners de Myai")
            .setDescription(description)
            .addFields({
              name: "Nombre total d'Owners",
              value: String(owners.length),
              inline: true
            })
            .setFooter({
              text: "Le propriétaire principal du .env est protégé."
            });

          await interaction.reply({
            embeds: [embedOwners],
            components: [
              new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                  .setCustomId("panel_owners_ajouter")
                  .setLabel("➕ Ajouter un Owner")
                  .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                  .setCustomId("panel_owners_retirer")
                  .setLabel("➖ Retirer un Owner")
                  .setStyle(ButtonStyle.Danger)
              )
            ],
            flags: MessageFlags.Ephemeral
          });

          return;
        }

        const ajouter =
          interaction.customId === "panel_owners_ajouter";

        const modal = new ModalBuilder()
          .setCustomId(
            ajouter
              ? "panel_owners_modal_ajouter"
              : "panel_owners_modal_retirer"
          )
          .setTitle(
            ajouter ? "Ajouter un Owner" : "Retirer un Owner"
          );

        const champ = new TextInputBuilder()
          .setCustomId("panel_owner_id")
          .setLabel("Identifiant Discord de l'utilisateur")
          .setStyle(TextInputStyle.Short)
          .setPlaceholder("Exemple : 123456789012345678")
          .setMinLength(17)
          .setMaxLength(20)
          .setRequired(true);

        modal.addComponents(
          new ActionRowBuilder().addComponents(champ)
        );

        await interaction.showModal(modal);
        return;
      }

      // BOUTONS DU PANNEAU MYAI
      if (
        interaction.customId === "panel_mode_rapide" ||
        interaction.customId === "panel_mode_precis" ||
        interaction.customId === "panel_aide" ||
        interaction.customId === "panel_traduction_auto" ||
        interaction.customId === "panel_config_langue_salon" ||
        interaction.customId === "panel_toggle_traduction_auto"
      ) {
        const configServeur = obtenirConfigServeur(interaction.guildId);

        const autorise =
          interaction.member?.roles?.cache?.some(
            role =>
              role.name === "Supporter ━ No Contact Me"
          );

        if (!autorise) {
          await interaction.reply({
            content: "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.customId === "panel_aide") {
          await interaction.reply({
            content:
              "⚡ **Rapide** : réponses courtes et directes.\n" +
              "🧠 **Précis** : réponses plus détaillées.\n" +
              "Utilise aussi `/ask` pour poser une question et `/mode` pour choisir ton mode.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.customId === "panel_traduction_auto") {
          const salonActuel = configServeur.traductionAuto.salonId;

          const selecteur = new ActionRowBuilder().addComponents(
            new ChannelSelectMenuBuilder()
              .setCustomId("panel_select_traduction_auto")
              .setPlaceholder("Choisis un ou plusieurs salons")
              .setChannelTypes(ChannelType.GuildText)
              .setMinValues(1)
              .setMaxValues(25)
          );

          await interaction.reply({
            content:
              "🌍 **Traduction automatique**\n" +
              "Choisis le salon où les messages devront être traduits.\n" +
              "Salon actuel : " + (salonActuel ? `<#${salonActuel}>` : "Aucun"),
            components: [selecteur],
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.customId === "panel_config_langue_salon") {
          const selecteur = new ActionRowBuilder().addComponents(
            new ChannelSelectMenuBuilder()
              .setCustomId("panel_choisir_salon_langue")
              .setPlaceholder("Choisis le salon à configurer")
              .setChannelTypes(ChannelType.GuildText)
              .setMinValues(1)
              .setMaxValues(1)
          );

          await interaction.reply({
            content: "🗣️ **Langue par salon**\\nChoisis le salon dont tu veux régler la langue.",
            components: [selecteur],
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.customId === "panel_toggle_traduction_auto") {
          configServeur.traductionAuto.actif =
            configServeur.traductionAuto.actif === false;

          sauvegarderConfig(config);

          await interaction.reply({
            content: configServeur.traductionAuto.actif
              ? "✅ Traduction automatique activée."
              : "⏸️ Traduction automatique désactivée.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        const nouveauMode =
          interaction.customId === "panel_mode_precis"
            ? "precis"
            : "rapide";

        modesUtilisateur.set(
          interaction.user.id,
          nouveauMode
        );

        await interaction.reply({
          content:
            nouveauMode === "precis"
              ? "🧠 Mode **Précis** activé !"
              : "⚡ Mode **Rapide** activé !",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      // ACTIONS PREMIUM : REGENERER, AMELIORER, SUPPRIMER
      const customId = interaction.customId;
      const actionPremium =
        customId.startsWith("regen_") ||
        customId.startsWith("ameliorer_") ||
        customId.startsWith("supprimer_");

      if (actionPremium) {
        const prefix = customId.startsWith("regen_")
          ? "regen_"
          : customId.startsWith("ameliorer_")
            ? "ameliorer_"
            : "supprimer_";

        const id = customId.slice(prefix.length);
        const donnee = reponsesActions.get(id);

        if (!donnee) {
          await interaction.reply({
            content: "❌ Cette réponse a expiré. Pose à nouveau ta question avec `/ask`.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (interaction.user.id !== donnee.userId) {
          await interaction.reply({
            content: "🔒 Seul l'auteur de cette réponse peut utiliser ces boutons.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (prefix === "supprimer_") {
          await interaction.deferUpdate();
          copies.delete(id);
          reponsesActions.delete(id);
          await interaction.message.delete();
          return;
        }

        await interaction.deferUpdate();

        try {
          const prompt = prefix === "regen_"
            ? donnee.question
            : "Améliore cette réponse en français. Rends-la plus claire, utile et bien structurée sans changer le sens.\n\nQuestion originale : " +
              donnee.question +
              "\n\nRéponse actuelle : " +
              donnee.texte;

          const resultat = await appelerGeminiRapide(
            prompt,
            {
              estLong: prompt.length > 1200,
              question: donnee.question,
              userId: interaction.user.id
            }
          );

          const nouveauTexte = resultat.texte || resultat;

          await interaction.message.edit({
            embeds: [
              creerEmbedMyai(
                nouveauTexte,
                resultat.modele
              )
            ],
            components: [
              creerBoutonsReponse(
                nouveauTexte,
                interaction.user.id,
                donnee.question
              )
            ]
          });
        } catch (error) {
          console.error("Erreur action premium :", error);
          await interaction.followUp({
            content: "❌ Impossible de traiter cette action pour le moment. Réessaie dans quelques instants.",
            flags: MessageFlags.Ephemeral
          });
        }

        return;
      }

      if (
        !interaction.customId.startsWith(
          "copier_"
        )
      ) {
        return;
      }

      const id =
        interaction.customId.replace(
          "copier_",
          ""
        );

      const texte =
        copies.get(id);

      if (!texte) {

        await interaction.reply({
          content:
            "❌ Ce texte n'est plus disponible.",
          flags:
            MessageFlags.Ephemeral
        });

        return;
      }

      await interaction.reply({
        content: texte,
        flags:
          MessageFlags.Ephemeral
      });

      return;
    }

    // ==================================================
    // COMMANDES SLASH
    // ==================================================

    if (
      !interaction.isChatInputCommand()
    ) {
      return;
    }

    // ==================================================
    // /IDEE
    // ==================================================

    if (interaction.commandName === "idee") {
      const modal = new ModalBuilder()
        .setCustomId("myai_idee_modal")
        .setTitle("Proposer une idée");

      const champ = new TextInputBuilder()
        .setCustomId("myai_idee_texte")
        .setLabel("Décris ton idée")
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder("Explique ton idée pour améliorer Myai...")
        .setMinLength(10)
        .setMaxLength(1000)
        .setRequired(true);

      modal.addComponents(
        new ActionRowBuilder().addComponents(champ)
      );

      await interaction.showModal(modal);
      return;
    }

    // ==================================================
    // /ASK
    // ==================================================

    if (
      interaction.commandName ===
      "ask"
    ) {

      if (
        !interaction.member?.roles?.cache?.some(
          role =>
            role.name ===
            "Supporter ━ No Contact Me"
        )
      ) {
        await interaction.reply({
          content:
            "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
          flags:
            MessageFlags.Ephemeral
        });

        return;
      }

      const question =
        interaction.options.getString(
          "question"
        );

      await interaction.deferReply();

      try {
        // MOTEUR INTELLIGENT /ASK V2
        // Utilise le contexte, la mémoire et le mode de l'utilisateur.
        const resultat =
          await genererAvecGemini(
            interaction.user.id,
            question
          );

        if (!resultat || !resultat.texte || !resultat.texte.trim()) {
          throw new Error("Réponse IA vide ou invalide.");
        }

        // Enregistre les échanges normaux dans la mémoire.
        // Les traductions restent exclues de la mémoire.
        if (!resultat.traduction) {
          ajouterConversation(
            interaction.user.id,
            "user",
            question
          );

          ajouterConversation(
            interaction.user.id,
            "assistant",
            resultat.texte
          );
        }

        const texte =
          resultat.texte ||
          resultat;

        const id =
          `${interaction.user.id}_${Date.now()}`;

        copies.set(
          id,
          texte
        );

        await interaction.editReply({
          embeds: [
            creerEmbedMyai(
              texte,
              resultat.modele
            )
          ],
          components: [
            creerBoutonsReponse(
              texte,
              interaction.user.id,
              question
            )
          ]
        });

      } catch (error) {
        console.error(
          "❌ Erreur /ask :",
          error
        );

        await interaction.editReply(
          "❌ Impossible d'obtenir une réponse pour le moment."
        );
      }

      return;
    }

    // ==================================================
    // /PANEL
    // ==================================================

    if (
      interaction.commandName ===
      "panel"
    ) {
      if (!estOwner(interaction.user.id)) {
        await interaction.reply({
          content: "🔒 Cette commande est réservée aux Owners de Myai.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const configServeur = obtenirConfigServeur(interaction.guildId);
      const modeActuel =
        obtenirModeUtilisateur(interaction.user.id);

      const panelEmbed = new EmbedBuilder()
        .setColor(0x8B5CF6)
        .setTitle("⚡ Myai — Panneau de contrôle")
        .setDescription(
          "Configure ton expérience Myai avec les commandes ci-dessous."
        )
        .addFields(
          {
            name: "🎛️ Mode actuel",
            value:
              modeActuel === "precis"
                ? "🧠 Précis"
                : "⚡ Rapide",
            inline: true
          },
          {
            name: "🛡️ Accès",
            value: "Supporter",
            inline: true
          },
          {
            name: "🌍 Traduction automatique",
            value: (
              "Salons : " +
              ((Array.isArray(configServeur.traductionAuto.salonsIds)
                ? configServeur.traductionAuto.salonsIds
                : (configServeur.traductionAuto.salonId ? [configServeur.traductionAuto.salonId] : [])
              ).map(id => `<#${id}>`).join(", ") || "Aucun") + "\n" +
              "État : " + (configServeur.traductionAuto.actif === false ? "Désactivée" : "Activée") + "\n" +
              "Langue : " + configServeur.traductionAuto.langue + "\n" +
              "Style : " + configServeur.traductionAuto.ton
            ),
            inline: false
          }
        )
        .setFooter({
          text: "Myai • Panneau personnel"
        });

      await interaction.reply({
        embeds: [panelEmbed],
        components: [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId("panel_mode_rapide")
              .setLabel("⚡ Rapide")
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId("panel_mode_precis")
              .setLabel("🧠 Précis")
              .setStyle(ButtonStyle.Primary)
          ),
          new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId("panel_aide")
              .setLabel("❓ Aide")
              .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
              .setCustomId("panel_traduction_auto")
              .setLabel("🌍 Ajouter des salons")
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId("panel_config_langue_salon")
              .setLabel("🗣️ Langue par salon")
              .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
              .setCustomId("panel_toggle_traduction_auto")
              .setLabel(configServeur.traductionAuto.actif === false ? "▶️ Activer" : "⏸️ Désactiver")
              .setStyle(configServeur.traductionAuto.actif === false ? ButtonStyle.Success : ButtonStyle.Danger)
          ),
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId("panel_langue_auto")
              .setPlaceholder("🌐 Langue de destination")
              .addOptions(
                { label: "Français", value: "fr", default: configServeur.traductionAuto.langue === "fr" },
                { label: "Anglais", value: "anglais", default: configServeur.traductionAuto.langue === "anglais" },
                { label: "Espagnol", value: "espagnol", default: configServeur.traductionAuto.langue === "espagnol" },
                { label: "Allemand", value: "allemand", default: configServeur.traductionAuto.langue === "allemand" },
                { label: "Italien", value: "italien", default: configServeur.traductionAuto.langue === "italien" },
                { label: "Portugais", value: "portugais", default: configServeur.traductionAuto.langue === "portugais" },
                { label: "Néerlandais", value: "néerlandais", default: configServeur.traductionAuto.langue === "néerlandais" },
                { label: "Polonais", value: "polonais", default: configServeur.traductionAuto.langue === "polonais" },
                { label: "Turc", value: "turc", default: configServeur.traductionAuto.langue === "turc" },
                { label: "Russe", value: "russe", default: configServeur.traductionAuto.langue === "russe" },
                { label: "🇸🇦 Arabe", value: "arabe", default: configServeur.traductionAuto.langue === "arabe" },
                { label: "🇨🇳 Chinois", value: "chinois", default: configServeur.traductionAuto.langue === "chinois" },
                { label: "🇯🇵 Japonais", value: "japonais", default: configServeur.traductionAuto.langue === "japonais" },
                { label: "🇰🇷 Coréen", value: "coréen", default: configServeur.traductionAuto.langue === "coréen" },
                { label: "🇬🇷 Grec", value: "grec", default: configServeur.traductionAuto.langue === "grec" },
                { label: "🇸🇪 Suédois", value: "suédois", default: configServeur.traductionAuto.langue === "suédois" },
                { label: "🇩🇰 Danois", value: "danois", default: configServeur.traductionAuto.langue === "danois" },
                { label: "🇳🇴 Norvégien", value: "norvégien", default: configServeur.traductionAuto.langue === "norvégien" },
                { label: "🇫🇮 Finnois", value: "finnois", default: configServeur.traductionAuto.langue === "finnois" },
                { label: "🇨🇿 Tchèque", value: "tchèque", default: configServeur.traductionAuto.langue === "tchèque" },
                { label: "🇭🇺 Hongrois", value: "hongrois", default: configServeur.traductionAuto.langue === "hongrois" },
                { label: "🇮🇩 Indonésien", value: "indonésien", default: configServeur.traductionAuto.langue === "indonésien" },
                { label: "🇹🇭 Thaï", value: "thaï", default: configServeur.traductionAuto.langue === "thaï" },
                { label: "🇻🇳 Vietnamien", value: "vietnamien", default: configServeur.traductionAuto.langue === "vietnamien" },
                { label: "🇺🇦 Ukrainien", value: "ukrainien", default: configServeur.traductionAuto.langue === "ukrainien" },
              )
          ),
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId("panel_ton_auto")
              .setPlaceholder("🎨 Style de traduction")
              .addOptions(
                { label: "Naturel", value: "naturel", default: configServeur.traductionAuto.ton === "naturel" },
                { label: "Professionnel", value: "professionnel", default: configServeur.traductionAuto.ton === "professionnel" },
                { label: "Familier", value: "familier", default: configServeur.traductionAuto.ton === "familier" },
                { label: "Style Discord", value: "discord", default: configServeur.traductionAuto.ton === "discord" }
              )
          ),
          new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId("panel_gestion_owners")
              .setLabel("👑 Gestion des Owners")
              .setStyle(ButtonStyle.Secondary)
          )
        ],
        flags: MessageFlags.Ephemeral
      });

      return;
    }

    // ==================================================
    // /MODE
    // ==================================================

    if (
      interaction.commandName ===
      "mode"
    ) {

      if (
        !interaction.member?.roles?.cache?.some(
          role =>
            role.name ===
            "Supporter ━ No Contact Me"
        )
      ) {
        await interaction.reply({
          content:
            "🔒 Tu n'as pas le rôle requis pour utiliser Myai.",
          flags:
            MessageFlags.Ephemeral
        });

        return;
      }

      const mode =
        interaction.options.getString(
          "type"
        );

      const userId =
        interaction.user.id;

      if (!mode) {

        const actuel =
          obtenirModeUtilisateur(
            userId
          );

        await interaction.reply({
          content:
            actuel === "precis"
              ? "🧠 Ton mode actuel est **Précis**."
              : "⚡ Ton mode actuel est **Rapide**.",
          flags:
            MessageFlags.Ephemeral
        });

        return;
      }

      modesUtilisateur.set(
        userId,
        mode
      );

      await interaction.reply({
        content:
          mode === "precis"
            ? "🧠 Mode **Précis** activé. Mes réponses seront plus détaillées."
            : "⚡ Mode **Rapide** activé. Mes réponses seront plus courtes et directes.",
        flags:
          MessageFlags.Ephemeral
      });

      return;
    }

    // ==================================================
    // /CLEAR
    // ==================================================

    // ==================================================
    // /HELP
    // ==================================================

    if (
      interaction.commandName ===
      "help"
    ) {
      await interaction.reply({
        content: "🤖 **MYAI — CENTRE D'AIDE**\n\n🧠 **INTELLIGENCE ARTIFICIELLE**\n`/ask question` — Poser une question à Myai.\n`@Myai ton message` — Discuter avec Myai.\n\n🎛️ **COMMANDES PERSONNELLES**\n`/mode` — Choisir le mode Rapide ou Précis.\n`/idee` — Envoyer une idée.\n`/help` — Afficher cette aide.\n`/panel` — Panneau de contrôle réservé aux Owners.\n\n🌍 **TRADUCTION**\n`+traduit langue` — Traduire le dernier message compatible.\n`+traduit2 langue` à `+traduit10 langue` — Traduire un message plus ancien.\nRépondre à un message et mentionner Myai avec `traduit` — Recevoir la traduction en français en message privé.\nTraduction automatique dans les salons configurés depuis le panel.\nLes commandes +traduit nécessitent le rôle Supporter.\n\n🗳️ **SONDAGES IA — OWNERS**\n`+sondage sujet` — Créer un sondage avec l'IA.\n`+sondage-fermer ID` — Fermer un sondage.\nVotes interactifs et possibilité de changer son vote.\n\n📢 **ANNONCES**\n`+annonce` — Ouvrir le formulaire de création d'annonce.\n`+annonce-stats` — Voir les statistiques.\n`+annonce-historique` — Consulter l'historique.\n\n👑 **OWNERS**\n`+owner ID_DISCORD` — Ajouter un Owner.\n\n📦 **SAUVEGARDES MYAI — OWNERS**\n`+sauvegarde Nom` — Créer une sauvegarde de la configuration.\n`+implant sauvegarde Nom` — Prévisualiser une implantation.\n`+implant sauvegarde confirmer Nom` — Confirmer l'implantation.\nLes Owners importés deviennent des Owners globaux.\n\n⚡ **SYSTÈME IA**\nGestion des quotas et des modèles de secours.\nGestion automatique des délais et des erreurs.\nBouton de copie sur les réponses compatibles.\n\n🔒 Certaines fonctions sont réservées aux Owners ou aux membres Supporter.",
        flags: MessageFlags.Ephemeral
      });

      return;
    }
  }
);

// ======================================================
// MESSAGES / MENTIONS
// ======================================================

client.on(
  "messageCreate",
  async message => {

    // 🌍 TRADUIRE LE MESSAGE AUQUEL L'UTILISATEUR RÉPOND
    if (
      message.reference &&
      message.mentions.has(client.user) &&
      message.content
        .replace(
          new RegExp(`<@!?${client.user.id}>`, "g"),
          ""
        )
        .trim()
        .toLowerCase() === "traduit"
    ) {

      if (
        !message.member?.roles?.cache?.some(
          role =>
            role.name ===
            "Supporter ━ No Contact Me"
        )
      ) {
        return;
      }

      try {

        const original =
          await message.channel.messages.fetch(
            message.reference.messageId
          );

        const texte =
          original.content?.trim();

        if (!texte) {
          await message.author.send(
            "❌ Le message auquel tu réponds ne contient pas de texte."
          ).catch(() => {});

          return;
        }

        const resultat =
          await appelerGeminiRapide(
            `Traduis le texte suivant en français.
Réponds uniquement avec la traduction.
Ne traduis pas la commande de l'utilisateur.

Texte à traduire :
${texte}`,
            {
              estLong:
                texte.length > 1200,

              question:
                texte,

              userId:
                message.author.id
            }
          );

        await message.author.send(
          `🌍 **Traduction :**\n\n${resultat.texte}`
        );

        await message.delete().catch(() => {});

      } catch (error) {

        console.error(
          "❌ Erreur traduction :",
          error
        );

      }

      return;
    }



    if (message.author.bot) {
      return;
    }

    if (!message.guild) {
      return;
    }

    // Ignorer les messages contenant @everyone
    if (message.content.includes("@everyone")) {
      return;
    }


    // ==================================================
    // MYAI V5 - SAUVEGARDES ET IMPLANTATION
    // ==================================================

    const commandeSauvegarde = message.content.trim();

    if (
      /^\+sauvegarde(?:\s|$)/i.test(commandeSauvegarde) ||
      /^\+implant\s+sauvegarde(?:\s|$)/i.test(commandeSauvegarde)
    ) {
      if (!estOwner(message.author.id)) {
        await message.reply(
          "🔒 Cette commande est réservée aux Owners de Myai."
        );
        return;
      }

      const creation = /^\+sauvegarde(?:\s|$)/i.test(
        commandeSauvegarde
      );

      // CREATION DE LA SAUVEGARDE
      if (creation) {
        const match = commandeSauvegarde.match(
          /^\+sauvegarde\s+(.+)$/i
        );

        if (!match) {
          await message.reply(
            "❌ Utilisation : +sauvegarde Nom"
          );
          return;
        }

        const nom = match[1].trim();

        if (!nom || nom.length > 80) {
          await message.reply(
            "❌ Le nom doit contenir entre 1 et 80 caractères."
          );
          return;
        }

        try {
          const serveur = structuredClone(
            obtenirConfigServeur(message.guildId)
          );

          serveur.traductionAuto ??= {};
          serveur.sondages ??= [];
          serveur.annonces ??= [];

          const traduction = serveur.traductionAuto;

          const ids = [
            ...(Array.isArray(traduction.salonsIds)
              ? traduction.salonsIds
              : []),
            ...(traduction.salonId ? [traduction.salonId] : []),
            ...Object.keys(traduction.salons || {})
          ];

          const idsUniques = [...new Set(ids.map(String))];
          const salonsMeta = {};

          await message.guild.channels.fetch().catch(() => null);

          for (const id of idsUniques) {
            const salon = message.guild.channels.cache.get(id);

            if (salon && salon.guildId === message.guildId) {
              salonsMeta[id] = {
                name: salon.name,
                type: salon.type
              };
            }
          }

          const sauvegarde = creerSauvegarde(nom, {
            sourceGuildId: message.guildId,
            sourceGuildName: message.guild.name,
            owners: Array.isArray(config.owners)
              ? [...new Set(
                  config.owners
                    .map(String)
                    .filter(id => /^\d{17,20}$/.test(id))
                )]
              : [],
            serveur,
            salonsMeta
          });

          await message.reply(
            "✅ **Sauvegarde créée !**\n\n" +
            "📦 Nom : **" + sauvegarde.nom + "**\n" +
            "🏠 Serveur : **" + message.guild.name + "**\n" +
            "👑 Owners : **" + sauvegarde.owners.length + "**\n" +
            "🌍 Salons de traduction : **" + idsUniques.length + "**\n" +
            "🗳️ Sondages : **" + serveur.sondages.length + "**\n" +
            "📢 Annonces : **" + serveur.annonces.length + "**\n\n" +
            "La sauvegarde est enregistrée."
          );
        } catch (erreur) {
          console.error("Erreur sauvegarde Myai :", erreur);

          await message.reply(
            "❌ Erreur pendant la sauvegarde : " + erreur.message
          );
        }

        return;
      }

      // IMPORTATION
      const match = commandeSauvegarde.match(
        /^\+implant\s+sauvegarde\s+(.+)$/i
      );

      if (!match) {
        await message.reply(
          "❌ Utilisation : +implant sauvegarde Nom"
        );
        return;
      }

      const argument = match[1].trim();
      const confirmation = argument.match(/^confirmer\s+(.+)$/i);
      const nom = confirmation ? confirmation[1].trim() : argument;

      if (!nom || nom.length > 80) {
        await message.reply("❌ Nom de sauvegarde invalide.");
        return;
      }

      let sauvegarde;

      try {
        sauvegarde = trouverSauvegarde(nom);
      } catch (erreur) {
        console.error("Erreur lecture sauvegardes :", erreur);

        await message.reply(
          "❌ Impossible de lire les sauvegardes."
        );
        return;
      }

      if (!sauvegarde) {
        await message.reply(
          "❌ Aucune sauvegarde trouvée sous le nom **" +
          nom + "**."
        );
        return;
      }

      const cleAttente =
        message.guildId + ":" + message.author.id;

      // CONFIRMATION DE L'IMPORTATION
      if (confirmation) {
        const attente = implantationsEnAttente.get(cleAttente);

        if (
          !attente ||
          attente.backupId !== sauvegarde.id ||
          attente.expire < Date.now()
        ) {
          implantationsEnAttente.delete(cleAttente);

          await message.reply(
            "⌛ Confirmation expirée ou absente.\n" +
            "Relance : +implant sauvegarde " + sauvegarde.nom
          );
          return;
        }

        try {
          if (
            !sauvegarde.serveur ||
            typeof sauvegarde.serveur !== "object"
          ) {
            throw new Error("Configuration de sauvegarde invalide.");
          }

          await message.guild.channels.fetch().catch(() => null);

          const serveurImporte = structuredClone(
            sauvegarde.serveur
          );

          serveurImporte.traductionAuto ??= {};

          const traduction = serveurImporte.traductionAuto;

          const anciensIds = [
            ...(Array.isArray(traduction.salonsIds)
              ? traduction.salonsIds
              : []),
            ...(traduction.salonId ? [traduction.salonId] : []),
            ...Object.keys(traduction.salons || {})
          ];

          const correspondances = new Map();
          const salonsNonTrouves = [];

          for (const ancienId of [...new Set(anciensIds.map(String))]) {
            const salonDirect =
              message.guild.channels.cache.get(ancienId);

            if (
              salonDirect &&
              salonDirect.guildId === message.guildId
            ) {
              correspondances.set(ancienId, salonDirect.id);
              continue;
            }

            const meta = sauvegarde.salonsMeta?.[ancienId];

            if (!meta || !meta.name) {
              salonsNonTrouves.push(ancienId);
              continue;
            }

            const candidats = message.guild.channels.cache.filter(
              salon =>
                salon.name.toLocaleLowerCase("fr") ===
                  String(meta.name).toLocaleLowerCase("fr") &&
                salon.type === meta.type
            );

            if (candidats.size === 1) {
              correspondances.set(
                ancienId,
                candidats.first().id
              );
            } else {
              salonsNonTrouves.push(meta.name);
            }
          }

          const nouveauxReglagesSalons = {};

          for (const [ancienId, reglage] of Object.entries(
            traduction.salons || {}
          )) {
            const nouveauId = correspondances.get(String(ancienId));

            if (nouveauId) {
              nouveauxReglagesSalons[nouveauId] = reglage;
            }
          }

          const idsDemandes = Array.isArray(traduction.salonsIds)
            ? traduction.salonsIds
            : (traduction.salonId ? [traduction.salonId] : []);

          const nouveauxIds = [
            ...new Set(
              idsDemandes
                .map(String)
                .map(id => correspondances.get(id))
                .filter(Boolean)
            )
          ];

          for (const id of Object.keys(nouveauxReglagesSalons)) {
            if (!nouveauxIds.includes(id)) {
              nouveauxIds.push(id);
            }
          }

          const salonPrincipal = traduction.salonId
            ? correspondances.get(String(traduction.salonId))
            : null;

          traduction.salonsIds = nouveauxIds;
          traduction.salonId = salonPrincipal || nouveauxIds[0] || null;
          traduction.salons = nouveauxReglagesSalons;

          serveurImporte.sondages = Array.isArray(
            serveurImporte.sondages
          ) ? serveurImporte.sondages : [];

          serveurImporte.annonces = Array.isArray(
            serveurImporte.annonces
          ) ? serveurImporte.annonces : [];

          // On remplace uniquement la configuration du serveur cible.
          config.serveurs ??= {};
          config.serveurs[message.guildId] = serveurImporte;

          // Les Owners importés deviennent des Owners globaux.
          const ownersImportes = Array.isArray(sauvegarde.owners)
            ? sauvegarde.owners
                .map(String)
                .filter(id => /^\d{17,20}$/.test(id))
            : [];

          config.owners = [
            ...new Set([
              ...(Array.isArray(config.owners)
                ? config.owners.map(String)
                : []),
              ...ownersImportes
            ])
          ].filter(id => /^\d{17,20}$/.test(id));

          sauvegarderConfig(config);
          implantationsEnAttente.delete(cleAttente);

          await message.reply(
            "✅ **Sauvegarde implantée !**\n\n" +
            "📦 Sauvegarde : **" + sauvegarde.nom + "**\n" +
            "🏠 Serveur cible : **" + message.guild.name + "**\n" +
            "👑 Owners importés ou déjà présents : **" +
              ownersImportes.length + "**\n" +
            "🌍 Salons associés : **" + nouveauxIds.length + "**\n" +
            "🗳️ Sondages importés : **" +
              serveurImporte.sondages.length + "**\n" +
            "📢 Annonces importées : **" +
              serveurImporte.annonces.length + "**\n" +
            "⚠️ Salons introuvables : **" +
              salonsNonTrouves.length + "**\n\n" +
            "Les autres serveurs n'ont pas été modifiés."
          );
        } catch (erreur) {
          console.error("Erreur implantation Myai :", erreur);

          await message.reply(
            "❌ Échec de l'implantation : " + erreur.message
          );
        }

        return;
      }

      // APERCU AVANT CONFIRMATION
      const serveurApercu = sauvegarde.serveur || {};
      const traductionApercu = serveurApercu.traductionAuto || {};

      const salonsApercu = Array.isArray(
        traductionApercu.salonsIds
      )
        ? traductionApercu.salonsIds
        : (traductionApercu.salonId
            ? [traductionApercu.salonId]
            : []);

      implantationsEnAttente.set(cleAttente, {
        backupId: sauvegarde.id,
        expire: Date.now() + 120000
      });

      await message.reply(
        "📦 **APERÇU DE L'IMPLANTATION**\n\n" +
        "Sauvegarde : **" + sauvegarde.nom + "**\n" +
        "Serveur d'origine : **" +
          (sauvegarde.sourceGuildName || "Inconnu") + "**\n" +
        "Serveur cible : **" + message.guild.name + "**\n\n" +
        "👑 Owners : **" + (sauvegarde.owners || []).length + "**\n" +
        "🌍 Salons de traduction : **" + salonsApercu.length + "**\n" +
        "🗳️ Sondages : **" +
          (serveurApercu.sondages || []).length + "**\n" +
        "📢 Annonces : **" +
          (serveurApercu.annonces || []).length + "**\n\n" +
        "⚠️ La configuration Myai de ce serveur sera remplacée.\n" +
        "Les réglages des autres serveurs resteront intacts.\n" +
        "Les Owners importés auront les droits Owner globaux.\n" +
        "Les anciens messages de sondages et d'annonces ne seront pas recréés.\n\n" +
        "Pour confirmer dans les 2 minutes :\n" +
        "**+implant sauvegarde confirmer " + sauvegarde.nom + "**"
      );

      return;
    }

    // ==================================================
    // COMMANDE +OWNER

    // ==================================================

    if (/^\+owner(?:\s|$)/i.test(message.content.trim())) {
      if (!estOwner(message.author.id)) {
        await message.reply(
          "🔒 Seuls les Owners de Myai peuvent ajouter des Owners."
        );
        return;
      }

      const correspondance = message.content
        .trim()
        .match(/^\+owner\s+(\d{17,20})$/i);

      if (!correspondance) {
        await message.reply(
          "❌ Utilisation : `+owner ID_DISCORD`"
        );
        return;
      }

      const nouvelOwnerId = correspondance[1];

      if (obtenirOwners().includes(nouvelOwnerId)) {
        await message.reply(
          "ℹ️ Cet utilisateur est déjà Owner de Myai."
        );
        return;
      }

      try {
        const nouvelOwner = await client.users.fetch(
          nouvelOwnerId
        );

        if (nouvelOwner.bot) {
          await message.reply(
            "❌ Impossible d'ajouter un compte bot comme Owner."
          );
          return;
        }

        if (!Array.isArray(config.owners)) {
          config.owners = [];
        }

        config.owners = [
          ...new Set([
            ...config.owners.map(String),
            nouvelOwnerId
          ])
        ];

        sauvegarderConfig(config);

        await message.reply(
          `✅ **${nouvelOwner.tag}** est maintenant Owner de Myai.\n` +
          "Son autorisation restera enregistrée après les redémarrages."
        );

        console.log(
          `👑 Nouvel Owner ajouté : ${nouvelOwner.tag} (${nouvelOwnerId}) par ${message.author.tag}.`
        );

      } catch (error) {
        console.error("Erreur commande +owner :", error);

        await message.reply(
          "❌ Impossible de vérifier cet identifiant Discord. Vérifie l'ID et réessaie."
        ).catch(() => {});
      }

      return;
    }

    // ==================================================
    // COMMANDES SONDAGES IA
    // ==================================================

    if (/^\+sondage(?:\s|$)/i.test(message.content.trim())) {
      if (!estOwner(message.author.id)) {
        await message.reply("🔒 Seuls les Owners peuvent créer des sondages.");
        return;
      }

      const sujet = message.content.trim().replace(/^\+sondage\s*/i, "").trim();

      if (!sujet) {
        await message.reply(
          "❌ Utilisation : `+sondage sujet du sondage`"
        );
        return;
      }

      await message.reply("🧠 Myai prépare ton sondage...");

      try {
        const resultat = await appelerGeminiRapide(
          `Crée un sondage clair et intéressant sur ce sujet : ${sujet}

Réponds uniquement avec un objet JSON valide au format :
{
  "question": "Question du sondage",
  "options": ["Choix 1", "Choix 2", "Choix 3", "Choix 4"]
}

Règles :
- Une question courte et compréhensible.
- Entre 2 et 5 choix.
- Choix courts, distincts et pertinents.
- Aucun texte en dehors du JSON.`,
          {
            estLong: false,
            question: sujet,
            userId: message.author.id
          }
        );

        const texteIA = String(resultat?.texte || "")
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/, "")
          .trim();

        const debut = texteIA.indexOf("{");
        const fin = texteIA.lastIndexOf("}");

        if (debut === -1 || fin <= debut) {
          throw new Error("Réponse JSON invalide de Gemini.");
        }

        const donnees = JSON.parse(texteIA.slice(debut, fin + 1));

        const question = String(donnees.question || "").trim();
        const options = Array.isArray(donnees.options)
          ? donnees.options
              .map(option => String(option).trim())
              .filter(Boolean)
              .slice(0, 5)
          : [];

        if (
          !question ||
          question.length > 250 ||
          options.length < 2
        ) {
          throw new Error("Question ou choix invalides.");
        }

        const configServeur = obtenirConfigServeur(message.guildId);

        configServeur.sondages ??= [];

        const sondage = {
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          question,
          options,
          votes: {},
          createdAt: new Date().toISOString(),
          createdBy: message.author.id,
          channelId: message.channelId,
          messageId: null,
          closed: false
        };

        const publication = await message.channel.send({
          embeds: [creerEmbedSondage(sondage)],
          components: creerBoutonsSondage(sondage)
        });

        sondage.messageId = publication.id;
        configServeur.sondages.push(sondage);

        // Conserver les 100 derniers sondages.
        configServeur.sondages =
          configServeur.sondages.slice(-100);

        sauvegarderConfig(config);

        await message.channel.send(
          `✅ Sondage créé ! Identifiant : \`${sondage.id}\``
        );

      } catch (error) {
        console.error("Erreur création sondage :", error);

        await message.channel.send(
          "❌ Myai n'a pas réussi à créer le sondage. Réessaie avec un sujet plus simple."
        );
      }

      return;
    }

    if (/^\+sondage-fermer(?:\s|$)/i.test(message.content.trim())) {
      if (!estOwner(message.author.id)) {
        await message.reply("🔒 Seuls les Owners peuvent fermer les sondages.");
        return;
      }

      const sondageId = message.content.trim()
        .replace(/^\+sondage-fermer\s*/i, "")
        .trim();

      if (!sondageId) {
        await message.reply("❌ Utilisation : `+sondage-fermer ID`");
        return;
      }

      const configServeur = obtenirConfigServeur(message.guildId);
      const sondage = (configServeur.sondages || [])
        .find(item => item.id === sondageId);

      if (!sondage) {
        await message.reply("❌ Sondage introuvable.");
        return;
      }

      if (sondage.closed) {
        await message.reply("ℹ️ Ce sondage est déjà fermé.");
        return;
      }

      sondage.closed = true;
      sondage.closedAt = new Date().toISOString();
      sauvegarderConfig(config);

      try {
        const salon = await client.channels.fetch(sondage.channelId);
        const publication = salon
          ? await salon.messages.fetch(sondage.messageId)
          : null;

        if (publication) {
          await publication.edit({
            embeds: [creerEmbedSondage(sondage)],
            components: creerBoutonsSondage(sondage)
          });
        }
      } catch (error) {
        console.error("Actualisation sondage fermé :", error);
      }

      await message.reply(
        `⏹️ Sondage \`${sondage.id}\` fermé. Votes enregistrés : **${Object.keys(sondage.votes || {}).length}**.`
      );
      return;
    }

    // ==================================================
    // STATISTIQUES ET HISTORIQUE DES ANNONCES
    // ==================================================

    if (
      ["+annonce-stats", "+annonce-historique"]
        .includes(message.content.trim().toLowerCase())
    ) {
      if (!estOwner(message.author.id)) {
        await message.reply("🔒 Seuls les Owners peuvent consulter les statistiques des annonces.");
        return;
      }

      const configServeur = obtenirConfigServeur(message.guildId);
      const historique = configServeur.annonces || [];

      if (message.content.trim().toLowerCase() === "+annonce-stats") {
        const total = historique.length;
        const envoyes = historique.reduce((s, a) => s + (a.envoyes || 0), 0);
        const echecs = historique.reduce((s, a) => s + (a.echecs || 0), 0);
        const cibles = historique.reduce((s, a) => s + (a.cibles || 0), 0);

        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(0x5865F2)
              .setTitle("📊 Statistiques des annonces")
              .addFields(
                { name: "Annonces enregistrées", value: String(total), inline: true },
                { name: "DM envoyés", value: String(envoyes), inline: true },
                { name: "Échecs", value: String(echecs), inline: true },
                { name: "Destinataires ciblés", value: String(cibles), inline: true }
              )
              .setTimestamp()
          ]
        });
      } else {
        if (!historique.length) {
          await message.reply("ℹ️ Aucun envoi d'annonce enregistré.");
          return;
        }

        const lignes = historique.slice(-10).reverse().map((annonce, index) => {
          const date = new Date(annonce.date).toLocaleString("fr-FR");
          return `**${index + 1}. ${date}** — ${annonce.envoyes} envoyés / ${annonce.echecs} échecs — auteur : <@${annonce.auteurId}>`;
        });

        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(0x5865F2)
              .setTitle("📜 Historique des annonces")
              .setDescription(lignes.join("\n"))
              .setFooter({ text: "10 derniers envois maximum" })
          ]
        });
      }

      return;
    }

    // ==================================================
    // COMMANDE +ANNONCE
    // ==================================================

    if (message.content.trim().toLowerCase() === "+annonce") {
      const bouton = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`myai_annonce_ouvrir:${message.author.id}`)
          .setLabel("Rédiger une annonce")
          .setEmoji("📢")
          .setStyle(ButtonStyle.Primary)
      );

      await message.reply({
        content:
          "📢 **Création d'une annonce**\\n" +
          "Clique sur le bouton ci-dessous pour rédiger ton message. " +
          "Il sera envoyé en message privé à tous les membres possédant le rôle **Supporter ━ No Contact Me**.",
        components: [bouton]
      });

      return;
    }

    // ==================================================
    // COMMANDES +TRADUIT
    // ==================================================

    const commandeTraduction = message.content
      .trim()
      .match(/^\+traduit(\d*)\b(?:\s+(.+))?$/i);

    if (commandeTraduction) {

      const position = commandeTraduction[1]
        ? Number(commandeTraduction[1])
        : 1;

      const langueDemandee =
        (commandeTraduction[2] || "").trim();

      if (position < 1 || position > 10) {
        await message.reply("❌ Utilise une commande entre +traduit et +traduit10.");
        return;
      }

      if (!langueDemandee) {
        await message.reply("❌ Indique une langue. Exemple : `+traduit2 anglais`.");
        return;
      }

      if (
        !message.member?.roles?.cache?.some(
          role => role.name === "Supporter ━ No Contact Me"
        )
      ) {
        await message.reply("🔒 Tu n'as pas le rôle requis pour utiliser Myai.");
        return;
      }

      const langueFinale = obtenirLangue(langueDemandee);

      if (!langueFinale) {
        await message.reply("❌ Langue non reconnue. Exemple : `+traduit anglais`.");
        return;
      }

      try {

        const historique =
          await message.channel.messages.fetch({
            limit: 100
          });

        const messages = [...historique.values()]
          .filter(msg =>
            msg.id !== message.id &&
            msg.createdTimestamp < message.createdTimestamp &&
            !msg.author.bot &&
            msg.content?.trim() &&
            !/^\+traduit\d*\b/i.test(msg.content.trim())
          )
          .sort(
            (a, b) =>
              b.createdTimestamp - a.createdTimestamp
          );

        const original = messages[position - 1];

        if (!original) {
          await message.reply(
            `❌ Je ne trouve pas le ${position === 1 ? "dernier" : position + "e"} message textuel à traduire.`
          );
          return;
        }

        const texte = original.content.trim();

        const resultat = await appelerGeminiRapide(
          `Tu es un traducteur professionnel.

Traduis exactement le texte suivant en ${langueFinale}.

RÈGLES :
- Retourne uniquement la traduction.
- Ne donne aucune explication.
- Ne résume pas.
- Ne supprime aucune information.
- Conserve le sens et les paragraphes.

TEXTE :
${texte}`,
          {
            estLong: texte.length > 1200,
            question: texte,
            userId: message.author.id
          }
        );

        const traduction = resultat?.texte?.trim();

        if (!traduction) {
          await message.reply("❌ Myai n'a pas réussi à produire la traduction.");
          return;
        }

        const morceaux =
          traduction.match(/[\s\S]{1,1900}/g) || [];

        for (const morceau of morceaux) {
          await message.channel.send(morceau);
        }

      } catch (error) {

        console.error("❌ Erreur commande +traduit :", error);

        await message.reply(
          "❌ Impossible de traduire ce message pour le moment."
        ).catch(() => {});

      }

      return;
    }


    // TRADUCTION AUTOMATIQUE MULTI-SALONS
    const configServeur = obtenirConfigServeur(message.guildId);
    const salonsAuto = Array.isArray(configServeur.traductionAuto.salonsIds)
      ? configServeur.traductionAuto.salonsIds
      : (configServeur.traductionAuto.salonId
          ? [configServeur.traductionAuto.salonId]
          : []);

    if (
      configServeur.traductionAuto.actif !== false &&
      salonsAuto.includes(message.channelId)
    ) {
      const texteAuto = message.content?.trim();

      // Ignorer les messages vides et les commandes de bot
      if (!texteAuto || texteAuto.startsWith("/")) {
        return;
      }

      try {
        const reglageSalon = configServeur.traductionAuto.salons?.[message.channelId] || {};

        const langueChoisie =
          reglageSalon.langue ||
          configServeur.traductionAuto.langue ||
          "fr";

        const langueAuto =
          obtenirLangue(langueChoisie) ||
          langueChoisie;

        const tonAuto = reglageSalon.ton || configServeur.traductionAuto.ton || "naturel";

        const consignesAuto = {
          naturel: "Utilise un ton naturel et fluide.",
          professionnel: "Utilise un ton professionnel et soigné.",
          familier: "Utilise un ton familier et détendu.",
          discord: "Utilise un ton convivial adapté à Discord."
        };

        const resultatAuto = await appelerGeminiRapide(
          `Traduis le texte suivant en ${langueAuto}.
Réponds uniquement avec la traduction, sans introduction.
Conserve le sens, les noms propres et la mise en forme.
Style : ${consignesAuto[tonAuto] || consignesAuto.naturel}

Texte :
${texteAuto}`,
          {
            estLong: texteAuto.length > 1200,
            question: texteAuto,
            userId: message.author.id
          }
        );

        const traductionAuto = resultatAuto?.texte?.trim();

        if (traductionAuto) {
          const morceaux = traductionAuto.match(/[\s\S]{1,1900}/g) || [];

          for (const morceau of morceaux) {
            await message.channel.send(morceau);
          }
        }
      } catch (error) {
        console.error("Erreur de traduction automatique :", error.message);
      }

      return;
    }

    if (
      !message.mentions.has(
        client.user
      )
    ) {
      return;
    }

    let question =
      message.content
        .replace(
          new RegExp(
            `<@!?${client.user.id}>`,
            "g"
          ),
          ""
        )
        .trim();

    if (!question) {

      await message.reply(
        "👋 Salut ! Pose-moi une question."
      );

      return;
    }

    if (
      !message.member?.roles?.cache?.some(
        role => role.name === "Supporter ━ No Contact Me"
      )
    ) {
      await message.reply(
        "🔒 Tu n'as pas le rôle requis pour utiliser Myai."
      );
      return;
    }

    // ==================================================
    // 🛡️ PROTECTION ANTI-ABUS
    // ==================================================

    if (demandeDangereuse(question)) {

      console.log(
        `🛡️ Demande bloquée de ${message.author.tag}`
      );

      await message.reply(
        messageProtection()
      );

      return;
    }

    console.log("");
    console.log(
      `📩 Message reçu de ${message.author.tag} : ${question}`
    );

    try {

      await message.channel.sendTyping();

      const userId =
        message.author.id;

      const image =
        message.attachments?.find(
          fichier =>
            fichier.contentType?.startsWith(
              "image/"
            )
        );

      const resultat =
        image
          ? await visionAvecFallback(
              question ||
                "Analyse cette image.",
              image.url,
              image.contentType
            )
          : await genererAvecGemini(
              userId,
              question
            );

      if (
        !resultat.traduction
      ) {

        ajouterConversation(
          userId,
          "user",
          question
        );

        ajouterConversation(
          userId,
          "assistant",
          resultat.texte
        );
      }

      const contenu =
        resultat.texte.length >
        1900
          ? resultat.texte.slice(
              0,
              1900
            ) + "..."
          : resultat.texte;

      const row =
        resultat.texte.length <=
        1900
          ? creerBoutonsReponse(
              resultat.texte,
              userId,
              question
            )
          : null;

      await message.reply({
        content: contenu,
        components: row
          ? [row]
          : []
      });

    } catch (error) {

      console.error(
        "❌ ERREUR MESSAGE :",
        error
      );

      try {

        await message.reply(
          "❌ Toutes les IA sont momentanément indisponibles. Réessaie dans quelques instants."
        );

      } catch (replyError) {

        console.error(
          "❌ Impossible d'envoyer l'erreur :",
          replyError
        );
      }
    }
  }
);

// ======================================================
// ERREURS NODE
// ======================================================

process.on(
  "unhandledRejection",
  error => {
    console.error(
      "❌ UNHANDLED REJECTION :",
      error
    );
  }
);

process.on(
  "uncaughtException",
  error => {
    console.error(
      "❌ UNCAUGHT EXCEPTION :",
      error
    );
  }
);

// ======================================================
// VERIFICATION ENV
// ======================================================

if (
  !process.env.DISCORD_TOKEN
) {

  console.error(
    "❌ DISCORD_TOKEN absent du .env"
  );

  process.exit(1);
}

if (
  !process.env.GEMINI_API_KEY
) {

  console.error(
    "❌ GEMINI_API_KEY absente du .env"
  );

  process.exit(1);
}

if (
  !process.env.CLIENT_ID
) {

  console.error(
    "❌ CLIENT_ID absent du .env"
  );

  process.exit(1);
}

// ======================================================
// CONNEXION
// ======================================================

client.login(
  process.env.DISCORD_TOKEN
);
