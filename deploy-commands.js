require("dotenv").config();

const {
  REST,
  Routes,
  SlashCommandBuilder
} = require("discord.js");

const commands = [

  /* =====================================================
     /ASK
  ===================================================== */

  new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Poser une question à Myai")
    .addStringOption(option =>
      option
        .setName("question")
        .setDescription("Ta question")
        .setRequired(true)
    ),

  /* =====================================================
     /TRADUIRE
  ===================================================== */

  new SlashCommandBuilder()
    .setName("traduire")
    .setDescription("Traduire un texte")
    .addStringOption(option =>
      option
        .setName("langue")
        .setDescription("Langue cible, exemple : anglais")
        .setRequired(true)
    )
    .addStringOption(option =>
      option
        .setName("texte")
        .setDescription("Texte à traduire")
        .setRequired(true)
    ),

  /* =====================================================
     /RESETIA
  ===================================================== */

  new SlashCommandBuilder()
    .setName("resetia")
    .setDescription("Réinitialiser ta mémoire avec Myai"),

  /* =====================================================
     /CLEAR
  ===================================================== */

  new SlashCommandBuilder()
    .setName("clear")
    .setDescription("Supprimer des messages")
    .addIntegerOption(option =>
      option
        .setName("nombre")
        .setDescription("Nombre de messages à supprimer")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(100)
    ),

  /* =====================================================
     /HELP
  ===================================================== */

  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Afficher l'aide de Myai")

].map(command => command.toJSON());

const rest = new REST({
  version: "10"
}).setToken(
  process.env.DISCORD_TOKEN
);

async function deploy() {

  try {

    console.log(
      "🔄 Installation des commandes..."
    );

    await rest.put(
      Routes.applicationCommands(
        process.env.CLIENT_ID
      ),
      {
        body: commands
      }
    );

    console.log(
      "✅ Commandes installées !"
    );

    console.log(
      "================================="
    );

    console.log("/ask");
    console.log("/traduire");
    console.log("/resetia");
    console.log("/clear");
    console.log("/help");

    console.log(
      "================================="
    );

  } catch (error) {

    console.error(
      "❌ Erreur :",
      error
    );
  }
}

deploy();
