import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  addDoc
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyB9EOff-4tXVJ2NUKf_WqSBvqxqitOA7MQ",
  authDomain: "secret-letter-tree.firebaseapp.com",
  projectId: "secret-letter-tree",
  storageBucket: "secret-letter-tree.firebasestorage.app",
  messagingSenderId: "405052621629",
  appId: "1:405052621629:web:766651148be7f3e4a5fb54",
  measurementId: "G-B69HW04QPB"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

let authPromise = null;

function normalizeRoomCode(code) {
  const normalized = String(code || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "");

  if (normalized.length < 3 || normalized.length > 24) {
    throw new Error("초대 코드는 영문/숫자/하이픈 3~24자로 입력해 주세요.");
  }

  return normalized;
}

function roomRef(roomCode) {
  return doc(db, "rooms", normalizeRoomCode(roomCode));
}

function joinRequestRef(roomCode, uid) {
  return doc(db, "rooms", normalizeRoomCode(roomCode), "joinRequests", uid);
}

function isPermissionDenied(error) {
  return error?.code === "permission-denied" ||
    error?.code === "firestore/permission-denied";
}

async function ensureAuth() {
  if (auth.currentUser) return auth.currentUser;

  if (!authPromise) {
    authPromise = new Promise((resolve, reject) => {
      const unsubscribe = onAuthStateChanged(auth, async (user) => {
        if (user) {
          unsubscribe();
          resolve(user);
          return;
        }

        try {
          const credential = await signInAnonymously(auth);
          unsubscribe();
          resolve(credential.user);
        } catch (error) {
          unsubscribe();
          reject(error);
        }
      });
    });
  }

  return authPromise;
}

async function requestJoin(roomCode, nickname) {
  const user = await ensureAuth();
  const requestRef = joinRequestRef(roomCode, user.uid);
  const existing = await getDoc(requestRef);

  if (existing.exists()) {
    const data = existing.data();
    if (data.status === "approved") return { role: "member", status: "approved" };
    if (data.status === "pending") return { role: "pending", status: "pending" };
  }

  await setDoc(requestRef, {
    uid: user.uid,
    nickname,
    status: "pending",
    requestedAt: serverTimestamp()
  }, { merge: true });

  return { role: "pending", status: "pending" };
}

async function applyRoom(roomCode, nickname) {
  const normalizedCode = normalizeRoomCode(roomCode);
  const user = await ensureAuth();
  const reference = roomRef(normalizedCode);

  try {
    await setDoc(reference, {
      ownerUid: user.uid,
      members: [user.uid],
      approvedUid: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    return { role: "owner", status: "active", roomCode: normalizedCode };
  } catch (error) {
    if (isPermissionDenied(error)) {
      try {
        const roomSnapshot = await getDoc(reference);

        if (roomSnapshot.exists()) {
          const room = roomSnapshot.data();
          if (room.ownerUid === user.uid) {
            return { role: "owner", status: "active", roomCode: normalizedCode };
          }
          if (room.members?.includes(user.uid)) {
            return { role: "member", status: "active", roomCode: normalizedCode };
          }
        }
      } catch (readError) {
        if (!isPermissionDenied(readError)) throw readError;
      }

      return requestJoin(normalizedCode, nickname);
    }
    throw error;
  }
}

function subscribeRoomState(roomCode, role, callback, errorCallback) {
  if (role === "owner" || role === "member") {
    return onSnapshot(roomRef(roomCode), (snapshot) => {
      if (!snapshot.exists()) {
        callback({ status: "missing" });
        return;
      }
      callback({ status: "active", room: snapshot.data() });
    }, errorCallback);
  }

  return onSnapshot(joinRequestRef(roomCode, auth.currentUser.uid), (snapshot) => {
    if (!snapshot.exists()) {
      callback({ status: "missing" });
      return;
    }
    callback({ status: snapshot.data().status });
  }, errorCallback);
}

function listenJoinRequests(roomCode, callback, errorCallback) {
  const requests = collection(db, "rooms", normalizeRoomCode(roomCode), "joinRequests");
  return onSnapshot(query(requests, where("status", "==", "pending")), (snapshot) => {
    callback(snapshot.docs.map((item) => ({ id: item.id, ...item.data() })));
  }, errorCallback);
}

async function approveJoinRequest(roomCode, uid) {
  const user = await ensureAuth();
  const normalizedCode = normalizeRoomCode(roomCode);
  const reference = roomRef(normalizedCode);
  const requestReference = joinRequestRef(normalizedCode, uid);

  await runTransaction(db, async (transaction) => {
    const roomSnapshot = await transaction.get(reference);
    const requestSnapshot = await transaction.get(requestReference);

    if (!roomSnapshot.exists()) throw new Error("우체국을 찾을 수 없습니다.");
    if (!requestSnapshot.exists()) throw new Error("승인 요청을 찾을 수 없습니다.");

    const room = roomSnapshot.data();
    const request = requestSnapshot.data();

    if (room.ownerUid !== user.uid) throw new Error("우체국 주인만 승인할 수 있습니다.");
    if (room.members.length !== 1) throw new Error("이미 두 사람이 입장한 우체국입니다.");
    if (request.status !== "pending") throw new Error("이미 처리된 승인 요청입니다.");
    if (request.uid !== uid) throw new Error("승인 요청 정보가 올바르지 않습니다.");

    transaction.update(reference, {
      members: [room.ownerUid, uid],
      approvedUid: uid,
      updatedAt: serverTimestamp()
    });
    transaction.update(requestReference, {
      status: "approved",
      approvedAt: serverTimestamp()
    });
  });
}

async function rejectJoinRequest(roomCode, uid) {
  const user = await ensureAuth();
  const normalizedCode = normalizeRoomCode(roomCode);
  const reference = roomRef(normalizedCode);
  const requestReference = joinRequestRef(normalizedCode, uid);
  const roomSnapshot = await getDoc(reference);

  if (!roomSnapshot.exists() || roomSnapshot.data().ownerUid !== user.uid) {
    throw new Error("우체국 주인만 요청을 거절할 수 있습니다.");
  }

  await updateDoc(requestReference, {
    status: "rejected",
    rejectedAt: serverTimestamp()
  });
}

function listenLetters(roomCode, callback, errorCallback) {
  const letters = collection(db, "rooms", normalizeRoomCode(roomCode), "letters");
  return onSnapshot(query(letters, orderBy("createdAt", "desc")), (snapshot) => {
    callback(snapshot.docs.map((item) => ({ id: item.id, ...item.data() })));
  }, errorCallback);
}

async function addLetter(roomCode, letter) {
  const user = await ensureAuth();
  const letters = collection(db, "rooms", normalizeRoomCode(roomCode), "letters");

  await addDoc(letters, {
    fromUid: user.uid,
    from: letter.from,
    to: letter.to,
    content: letter.content,
    date: letter.date,
    replies: [],
    createdAt: serverTimestamp()
  });
}

async function addReply(roomCode, letterId, reply) {
  const user = await ensureAuth();
  const reference = doc(db, "rooms", normalizeRoomCode(roomCode), "letters", letterId);

  await updateDoc(reference, {
    replies: arrayUnion({
      fromUid: user.uid,
      from: reply.from,
      text: reply.text,
      createdAt: Date.now()
    })
  });
}

function listenWishes(callback, errorCallback) {
  const wishes = collection(db, "wishes");
  return onSnapshot(query(wishes, orderBy("createdAt", "desc")), (snapshot) => {
    callback(snapshot.docs.map((item) => ({ id: item.id, ...item.data() })));
  }, errorCallback);
}

async function seedDefaultWishes() {
  const user = await ensureAuth();
  const defaults = [
    {
      id: "welcome-health",
      nickname: "은뉴뉴",
      text: "올해도 건강하고 웃을 일만 가득하기",
      date: "2026.12.21",
      fruit: "🍑"
    },
    {
      id: "welcome-happiness",
      nickname: "은뉴뉴",
      text: "소중한 사람과 행복한 추억 많이 쌓기",
      date: "2026.12.21",
      fruit: "🍓"
    }
  ];

  await Promise.all(defaults.map(async (wish) => {
    const reference = doc(db, "wishes", wish.id);
    const snapshot = await getDoc(reference);

    if (!snapshot.exists()) {
      await setDoc(reference, {
        nickname: wish.nickname,
        text: wish.text,
        date: wish.date,
        fruit: wish.fruit,
        ownerUid: user.uid,
        isDefault: true,
        createdAt: serverTimestamp()
      });
    }
  }));
}

async function addWish(wish) {
  const user = await ensureAuth();
  await addDoc(collection(db, "wishes"), {
    nickname: wish.nickname,
    text: wish.text,
    date: wish.date,
    fruit: wish.fruit,
    ownerUid: user.uid,
    createdAt: serverTimestamp()
  });
}

async function deleteWish(wishId) {
  await ensureAuth();
  await deleteDoc(doc(db, "wishes", wishId));
}

function getCurrentUid() {
  return auth.currentUser?.uid || null;
}

export const firebaseBridge = {
  initialize: ensureAuth,
  applyRoom,
  subscribeRoomState,
  listenJoinRequests,
  approveJoinRequest,
  rejectJoinRequest,
  listenLetters,
  addLetter,
  addReply,
  listenWishes,
  seedDefaultWishes,
  addWish,
  deleteWish,
  getCurrentUid
};
