import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { Resend } from "resend";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// 0. LIGHTWEIGHT PING ROUTE
app.get("/api/ping", (req, res) => {
    res.status(200).send("OK");
});

app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'] }));
app.use(express.json());
app.use(express.static("public"));

// Initialize Resend
const resend = new Resend(process.env.RESEND_API_KEY);

// Initialize Firebase safely
let db;
let projectId;
try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    db = admin.firestore();
    projectId = serviceAccount.project_id;
    console.log("✅ Firebase initialized");
} catch (err) {
    console.error("❌ FIREBASE INIT FAILED:", err);
    process.exit(1);
}

// ===== SIGN-IN =====
// Public web settings (not secrets). The one matching the server's own Firebase project is used.
const WEB_CONFIGS = {
    "tripsheet-9ea74": {
        apiKey: "AIzaSyBc9Hs-Oef3hSuuRY1KWiP51E8oVy4yKik",
        authDomain: "tripsheet-9ea74.firebaseapp.com",
        projectId: "tripsheet-9ea74",
        appId: "1:610091199059:web:99bc24ed74e78d899834a6"
    },
    "pakisa-bookings": {
        apiKey: "AIzaSyDlRegs0tOy3YENNf7A12Gnxb_Plvyvi7E",
        authDomain: "pakisa-bookings.firebaseapp.com",
        projectId: "pakisa-bookings",
        appId: "1:65720853256:web:1f3497edd91a38eb1ac2bd"
    }
};
if (!WEB_CONFIGS[projectId]) console.error("❌ No sign-in settings for Firebase project:", projectId);

// Who may book:
// 1. Anyone in the Firestore "staff" collection. The document ID is the person's User UID
//    (Firebase > Authentication > Users) and it has one field, "name". Delete it to stop them booking.
//    The UID is used, not the email, because anyone can register a login under an email they don't own.
// 2. Verified @pakisalogistics.co.za accounts, and verified accounts listed in
//    ALLOWED_EMAILS (comma separated) in the hosting settings.
const ALLOWED_DOMAIN = "@pakisalogistics.co.za";
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || "").toLowerCase().split(",").map(e => e.trim()).filter(Boolean);

async function requireLogin(req, res, next) {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    let user;
    try {
        user = await admin.auth().verifyIdToken(token);
    } catch (err) {
        return res.status(401).json({ success: false, error: "Please sign in." });
    }
    const email = (user.email || "").toLowerCase();
    let staff;
    try {
        staff = await db.collection("staff").doc(user.uid).get();
    } catch (err) {
        console.error("Staff list could not be read:", err);
        return res.status(503).json({ success: false, error: "Could not check your login. Try again." });
    }
    const allowed = staff.exists ||
        (user.email_verified === true && (email.endsWith(ALLOWED_DOMAIN) || ALLOWED_EMAILS.includes(email)));
    if (!allowed) return res.status(403).json({ success: false, error: "This account is not allowed." });
    req.userEmail = email;
    req.userName = String((staff.exists && staff.data().name) || user.name || email).replace(/\s+/g, " ").trim();
    next();
}

app.get("/api/auth-config", (req, res) => {
    const config = WEB_CONFIGS[projectId];
    if (!config) return res.status(500).json({ error: "Sign-in is not set up." });
    res.json(config);
});
// ===== END SIGN-IN =====

// ===== NEW: Meta WhatsApp Cloud API helper =====
async function sendWhatsApp(toNumber, bodyText) {
    const token   = process.env.WHATSAPP_TOKEN;
    const phoneId = process.env.WHATSAPP_PHONE_ID;
    if (!token || !phoneId || !toNumber) return;

    // Normalise SA local (0XXXXXXXXX) → E.164 (+27XXXXXXXXX)
    let e164 = String(toNumber).replace(/[^\d+]/g, "");
    if (/^0\d{9}$/.test(e164)) e164 = "+27" + e164.slice(1);
    if (!e164.startsWith("+")) e164 = "+" + e164;

    try {
        const res = await fetch(
            `https://graph.facebook.com/v19.0/${phoneId}/messages`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    messaging_product: "whatsapp",
                    to: e164,
                    type: "text",
                    text: { body: bodyText }
                })
            }
        );
        if (!res.ok) {
            console.error("WhatsApp send failed:", toNumber, await res.text());
        }
    } catch (e) {
        console.error("WhatsApp send error:", toNumber, e.message);
    }
}
// ===== END NEW =====

// 1. BOOTSTRAP ROUTE
app.get("/api/bootstrap", requireLogin, async (req, res) => {
    try {
        const [driversSnap, vehiclesSnap] = await Promise.all([
            db.collection("drivers").limit(100).get(),
            db.collection("vehicles").limit(100).get()
        ]);
        res.json({
            currentUser: req.userName,
            drivers: driversSnap.docs.map(d => ({ id: d.id, ...d.data() })),
            vehicles: vehiclesSnap.docs.map(v => ({ id: v.id, ...v.data() }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. BOOKING ROUTE
app.post("/api/book", requireLogin, async (req, res) => {
    try {
        const { depot, shift, vehicle, drivers } = req.body;

        let toRecipients = [];
        if (depot === "FedEx") {
            toRecipients = (shift === "Morning")
                ? ["SSASOC@fedex.com", "moeketsi.malema@fedex.com", "petrus.mphutlane@fedex.com", "SSASecurityControlRoom@corp.ds.fedex.com", "moeketsi.ncongwane@fedex.com"]
                : ["SSASOC@fedex.com", "lucky.mokoena@fedex.com", "ntomibikayise.mntande.osv@fedex.com", "SSASecurityControlRoom@corp.ds.fedex.com", "ambani.muilambudzi@fedex.com", "stshabalala@fedex.com", "sipho.manaka@fedex.com", "selby.mufamadi@fedex.com", "valdemiro.macome@fedex.com"];
        } else if (depot === "Brima") {
            toRecipients = ["rebecca.ndhlovu@brima.com", "gauteng.collections@brima.com", "richard.mohlala@brima.com"];
        }

        const driverDetails = drivers.map(d => `Name: ${d.name} ${d.surname}\nID: ${d.idNumber}`).join("\n\n");
        const emailBody = `${driverDetails}\n\nVehicle Reg: ${vehicle}\nShift: ${shift}\nBooked by: ${req.userName}\n\n---\nSystem Generated Message: This is an automated notification for site access verification.`;

        // Resend reports a refused email in `error`; it does not throw.
        const { error: emailError } = await resend.emails.send({
            from: 'Pakisa Logistics <bookings@pakisalogistics.co.za>',
            to: toRecipients,
            cc: ['tebogo@pakisalogistics.co.za', 'ops1@pakisalogistics.co.za'],
            subject: 'Pakisa Access',
            text: emailBody
        });
        if (emailError) {
            console.error("Email refused:", emailError);
            return res.status(502).json({ success: false, error: "The email was NOT sent. Try again, or phone the depot." });
        }

        // The email has gone, so a failed save must not look like a failed booking (they would send it twice).
        try {
            await db.collection("bookings").add({ ...req.body, bookedBy: req.userEmail, bookedByName: req.userName, timestamp: admin.firestore.FieldValue.serverTimestamp() });
        } catch (e) {
            console.error("Booking emailed but NOT saved:", e);
        }

        // ===== NEW: WhatsApp supervisors (non-fatal) =====
        try {
            const sups = Array.isArray(req.body.supervisorNumbers)
                ? req.body.supervisorNumbers
                : [];

            const waText =
                `New Pakisa booking for ${depot} (${shift})\n` +
                `Vehicle: ${vehicle}\n` +
                `Drivers:\n${drivers.map(d => `- ${d.name} ${d.surname} (ID ${d.idNumber})`).join("\n")}\n\n` +
                `Reply APPROVED or REJECTED.`;

            await Promise.allSettled(
                sups.map(s => sendWhatsApp(s.phone, waText))
            );
        } catch (e) {
            console.error("WhatsApp notify failed (non-fatal):", e);
        }
        // ===== END NEW =====

        res.json({ success: true });
    } catch (err) {
        console.error("Booking Error:", err);
        res.status(500).json({ success: false, error: "Internal Server Error" });
    }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, "0.0.0.0", () => console.log(`🚀 Server running on port ${PORT}`));
