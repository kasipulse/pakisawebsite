// Shared sign-in helper. The server says which Firebase project it uses,
// so the page and the server can never be set to different ones.
import { initializeApp } from "https://www.gstatic.com/firebasejs/9.22.0/firebase-app.js";
import { getAuth, signInWithPopup, signInWithEmailAndPassword, signOut, GoogleAuthProvider, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/9.22.0/firebase-auth.js";

const res = await fetch("/api/auth-config");
if (!res.ok) throw new Error("Sign-in is not set up on the server.");
const auth = getAuth(initializeApp(await res.json()));

// Resolves once with the signed-in user, or null.
export const currentUser = () => new Promise(resolve => {
    const stop = onAuthStateChanged(auth, user => { stop(); resolve(user); });
});

// Always ask which Google account to use, so nobody gets stuck on the wrong one.
const google = new GoogleAuthProvider();
google.setCustomParameters({ prompt: "select_account" });
export const signIn = () => signInWithPopup(auth, google);
export const signInWithPassword = (email, password) => signInWithEmailAndPassword(auth, email, password);
export const logOut = () => signOut(auth);

// fetch() with proof of who is signed in. Goes to the login page if refused.
export async function authFetch(url, options = {}) {
    const user = await currentUser();
    if (!user) { window.location.replace("/login.html"); throw Object.assign(new Error("Not signed in"), { signIn: true }); }
    const token = await user.getIdToken();
    const reply = await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
    if (reply.status === 401 || reply.status === 403) {
        await logOut();
        window.location.replace(reply.status === 403 ? "/login.html?denied=1" : "/login.html");
        throw Object.assign(new Error("Sign-in refused"), { signIn: true });
    }
    return reply;
}
