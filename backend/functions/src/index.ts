import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onValueWritten } from "firebase-functions/v2/database";

initializeApp();

export const mirrorPresenceToFirestore = onValueWritten("/status/{uid}", async (event) => {
  const uid = event.params.uid;
  const value = event.data.after.val() as { state?: string; lastChanged?: number } | null;

  if (!uid || !value) return;

  const db = getFirestore();
  await db
    .collection("users")
    .doc(uid)
    .set(
      {
        online: value.state === "online",
        lastSeenAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );
});

export const notifyOnNewMessage = onDocumentCreated("chats/{chatId}/messages/{messageId}", async (event) => {
  const chatId = event.params.chatId;
  const messageId = event.params.messageId;
  const message = event.data?.data() as
    | { senderId?: string; text?: string; attachment?: { kind?: string } | null }
    | undefined;

  if (!chatId || !messageId || !message?.senderId) return;

  const db = getFirestore();
  const chatRef = db.collection("chats").doc(chatId);
  const chatSnap = await chatRef.get();
  if (!chatSnap.exists) return;

  const chat = chatSnap.data() as { members?: string[]; title?: string; type?: string };
  const recipients = (chat.members || []).filter((uid) => uid !== message.senderId);
  if (!recipients.length) return;

  const senderSnap = await db.collection("users").doc(message.senderId).get();
  const sender = senderSnap.data() as { nickname?: string; displayName?: string } | undefined;
  const senderName = sender?.nickname || sender?.displayName || "Someone";

  const recipientSnaps = await Promise.all(recipients.map((uid) => db.collection("users").doc(uid).get()));
  const tokenOwners = new Map<string, string[]>();
  const tokens: string[] = [];

  for (const snap of recipientSnaps) {
    if (!snap.exists) continue;
    const data = snap.data() as { fcmTokens?: string[] };
    for (const token of data.fcmTokens || []) {
      tokens.push(token);
      const owners = tokenOwners.get(token) || [];
      owners.push(snap.id);
      tokenOwners.set(token, owners);
    }
  }

  if (!tokens.length) return;

  const title = chat.title?.trim()
    ? `${senderName} in ${chat.title}`
    : chat.type === "dm"
      ? senderName
      : `${senderName} in chat`;

  const body =
    message.text?.trim() ||
    (message.attachment?.kind ? `${message.attachment.kind[0].toUpperCase()}${message.attachment.kind.slice(1)}` : "New message");

  const messaging = getMessaging();
  const response = await messaging.sendEachForMulticast({
    tokens: Array.from(new Set(tokens)),
    notification: { title, body },
    data: {
      chatId,
      messageId,
      senderId: message.senderId
    },
    webpush: {
      fcmOptions: {
        link: `/chat/${chatId}`
      }
    }
  });

  const invalidTokens: string[] = [];
  response.responses.forEach((r, index) => {
    if (r.success) return;
    const code = r.error?.code || "";
    if (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token")) {
      invalidTokens.push(Array.from(new Set(tokens))[index]);
    }
  });

  if (!invalidTokens.length) return;

  const uidToTokens = new Map<string, string[]>();
  for (const token of invalidTokens) {
    const owners = tokenOwners.get(token) || [];
    for (const uid of owners) {
      const current = uidToTokens.get(uid) || [];
      current.push(token);
      uidToTokens.set(uid, current);
    }
  }

  await Promise.all(
    Array.from(uidToTokens.entries()).map(([uid, userTokens]) =>
      db
        .collection("users")
        .doc(uid)
        .set({ fcmTokens: FieldValue.arrayRemove(...userTokens) }, { merge: true })
    )
  );
});
