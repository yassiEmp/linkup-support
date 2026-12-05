const {
  onDocumentCreated,
  onDocumentUpdated,
} = require("firebase-functions/firestore");
const {onCall} = require("firebase-functions/https");
const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();
const messaging = admin.messaging();

// Doit correspondre au canal créé dans android/.../MainActivity.kt
const ANDROID_CHANNEL = "lovelink_alerts";

/**
 * Envoie une notification Push à un utilisateur (Android + iOS).
 * - Android : priorité haute + canal "lovelink_alerts" => bannière, son,
 *   vibration (selon les réglages du téléphone).
 * - iOS : son par défaut, priorité immédiate.
 * Si le token n'est plus valide (app désinstallée...), il est retiré du profil.
 * @param {string} userId destinataire
 * @param {{title: string, body: string, data: Object, tag: string}} n contenu
 * @return {Promise<string|null>} id du message FCM, ou null
 */
async function sendPush(userId, n) {
  const userSnap = await db.collection("users").doc(userId).get();
  const token = userSnap.get("fcmToken");
  if (!token) {
    console.log(`Push ignorée : aucun token pour ${userId}`);
    return null;
  }
  const data = {};
  for (const [k, v] of Object.entries(n.data || {})) {
    if (v !== undefined && v !== null) data[k] = String(v);
  }
  data.title = n.title;
  data.body = n.body;
  try {
    const id = await messaging.send({
      token,
      notification: {title: n.title, body: n.body},
      data,
      android: {
        priority: "high",
        notification: {
          channelId: ANDROID_CHANNEL,
          sound: "default",
          defaultVibrateTimings: true,
          tag: n.tag,
          icon: "ic_stat_notification",
          color: "#9C27B0",
        },
      },
      apns: {
        headers: {"apns-priority": "10"},
        payload: {aps: {sound: "default"}},
      },
    });
    console.log(`Push envoyée à ${userId} (${data.type}) : ${id}`);
    return id;
  } catch (err) {
    const code = err && err.code;
    console.error(`Échec Push vers ${userId} (${code}) :`, err.message);
    if (code === "messaging/registration-token-not-registered" ||
        code === "messaging/invalid-registration-token") {
      await db.collection("users").doc(userId).update({
        fcmToken: admin.firestore.FieldValue.delete(),
      }).catch(() => null);
      console.log(`Token invalide retiré pour ${userId}`);
    }
    return null;
  }
}

/**
 * Prénom affichable d'un utilisateur.
 * @param {Object|undefined} u données du profil
 * @return {string}
 */
function displayName(u) {
  const n = (u && (u.firstName || u.userName) || "").toString().trim();
  return n || "Quelqu'un";
}

/**
 * Like : l'app ajoute l'uid de celui qui like dans users/{id}.likedBy.
 * On détecte les nouveaux likes et on prévient la personne likée.
 */
exports.onUserLiked = onDocumentUpdated("users/{userId}", async (event) => {
  const before = event.data.before.get("likedBy") || [];
  const after = event.data.after.get("likedBy") || [];
  const newLikers = after.filter((id) => !before.includes(id));
  if (newLikers.length === 0) return null;
  const likedId = event.params.userId;

  for (const likerId of newLikers) {
    if (!likerId || likerId === likedId) continue;
    const liker = (await db.collection("users").doc(likerId).get()).data();
    const name = displayName(liker);
    await sendPush(likedId, {
      title: "Nouveau favori ⭐",
      body: `${name} a ajouté ton profil à ses favoris`,
      tag: `like_${likerId}`,
      data: {type: "like", fromUserId: likerId, senderName: name},
    });
  }
  return null;
});

/**
 * Nouveau message (texte, sticker, photo/vidéo ou réponse à une story).
 * Le contenu n'apparaît dans la notification que pour les abonnés Premium,
 * comme dans l'app (sinon le message est flouté).
 */
exports.sendMessageNotification = onDocumentCreated(
    "chats/{chatId}/messages/{messageId}",
    async (event) => {
      try {
        const msg = event.data.data();
        const senderId = msg.senderId;
        const chatId = event.params.chatId;

        const chat = (await db.collection("chats").doc(chatId).get()).data();
        const participants = (chat && chat.participants) || [];
        const sender = (await db.collection("users")
            .doc(senderId).get()).data();
        const senderName = displayName(sender);

        for (const recipientId of participants) {
          if (!recipientId || recipientId === senderId) continue;

          // Pas de notification si le destinataire a bloqué l'expéditeur.
          const blocked = await db.collection("users").doc(recipientId)
              .collection("blockedUsers").doc(senderId).get();
          if (blocked.exists) {
            console.log(`Push ignorée : ${recipientId} a bloqué ${senderId}`);
            continue;
          }

          const recipient = (await db.collection("users")
              .doc(recipientId).get()).data() || {};
          const premium = recipient.isPremium === true;
          const storyReply = msg.isStoryReply === true &&
            (msg.storyOwnerId || recipientId) === recipientId;

          let preview;
          if (msg.isSticker) {
            preview = `${msg.stickerEmoji || ""} Sticker`.trim();
          } else if (msg.mediaType === "image") {
            preview = "📷 Photo";
          } else if (msg.mediaType === "video") {
            preview = "🎥 Vidéo";
          } else {
            const t = (msg.text || "").toString();
            preview = t.length > 120 ? `${t.slice(0, 117)}…` : t;
          }

          const title = storyReply ?
            `${senderName} a répondu à ta story` :
            senderName;
          const body = premium ?
            preview :
            (storyReply ?
              "Ouvre l'app pour voir sa réponse ✨" :
              "Tu as reçu un nouveau message 💬");

          await sendPush(recipientId, {
            title,
            body,
            tag: `chat_${chatId}`,
            data: {
              type: storyReply ? "story_reply" : "message",
              chatId,
              senderId,
              senderName,
            },
          });
        }
        return null;
      } catch (error) {
        console.error("Erreur notification message :", error);
        return null;
      }
    },
);

/**
 * Ancien déclencheur (collection "likes", que l'app n'utilise plus).
 * Conservé tel quel pour ne rien casser ; les likes passent par onUserLiked.
 */
exports.sendLikeNotification = onDocumentCreated(
    "likes/{likeId}",
    async (event) => {
      const like = event.data.data();
      if (!like || !like.toUserId || !like.fromUserId) return null;
      const liker = (await db.collection("users")
          .doc(like.fromUserId).get()).data();
      await sendPush(like.toUserId, {
        title: "Nouveau like 💜",
        body: `${displayName(liker)} a liké ton profil !`,
        tag: `like_${like.fromUserId}`,
        data: {type: "like", fromUserId: like.fromUserId},
      });
      return null;
    },
);

exports.updateFCMToken = onCall(async (request) => {
  if (!request.auth) {
    throw new Error("L'utilisateur doit être authentifié");
  }
  const fcmToken = request.data.token;
  if (!fcmToken) {
    throw new Error("Le token FCM est requis");
  }
  await db.collection("users").doc(request.auth.uid).set({
    fcmToken: fcmToken,
    fcmTokenUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, {merge: true});
  return {success: true, message: "Token mis à jour"};
});
