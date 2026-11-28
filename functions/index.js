const { setGlobalOptions } = require('firebase-functions/v2');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentCreated, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const nodemailer = require('nodemailer');
const admin = require('firebase-admin');
const crypto = require('crypto');
admin.initializeApp();

// ⚡ OPTIMISATION PERFORMANCE : Configuration globale v2 (512MiB, région us-central1, maxInstances)
setGlobalOptions({
    region: 'us-central1',
    memory: '512MiB',
    maxInstances: 10,
    concurrency: 80
});

// Helper : Vérification Firebase App Check tolérante en dev
const verifyAppCheck = (request) => {
    // Si App Check n'est pas encore configuré avec le debug token dans la console, ne pas bloquer les utilisateurs
    if (!request?.app && process.env.FUNCTIONS_EMULATOR !== 'true' && process.env.ENFORCE_APP_CHECK === 'true') {
        throw new HttpsError(
            'failed-precondition',
            'L\'appel doit provenir d\'une application officielle authentifiée (App Check).'
        );
    }
};

// ⚡ Cache mémoire local pour assertAppVersionValid (TTL: 5 minutes)
let cachedVersionConfig = null;
let lastVersionConfigFetch = 0;
const VERSION_CACHE_TTL_MS = 5 * 60 * 1000;

// 🛡️ Helper : Vérification de la version de l'application & mode maintenance
const assertAppVersionValid = async (request) => {
    try {
        const now = Date.now();
        if (!cachedVersionConfig || (now - lastVersionConfigFetch > VERSION_CACHE_TTL_MS)) {
            const db = admin.firestore();
            const configDoc = await db.collection('config').doc('app_version').get();
            if (configDoc.exists) {
                cachedVersionConfig = configDoc.data() || {};
                lastVersionConfigFetch = now;
            } else {
                cachedVersionConfig = {};
                lastVersionConfigFetch = now;
            }
        }
        const config = cachedVersionConfig;
        const minRequired = Number(config.minRequiredBuildNumber || 1);
        const isMaintenance = config.isMaintenance === true;

        if (isMaintenance) {
            throw new HttpsError(
                'unavailable',
                'SERVEUR_EN_MAINTENANCE: L\'application est actuellement en maintenance pour amélioration de service. Veuillez réessayer plus tard.'
            );
        }

        const clientBuild = Number(request?.data?.clientBuildNumber ?? 1);
        if (clientBuild < minRequired) {
            throw new HttpsError(
                'failed-precondition',
                'VERSION_OBSOLETE: Cette version de l\'application n\'est plus supportée. Veuillez installer la dernière mise à jour.'
            );
        }
    } catch (err) {
        if (err instanceof HttpsError) throw err;
        console.error('Erreur vérification assertAppVersionValid:', err);
    }
};

// 🔒 Helper : Vérification des droits Administrateur
const verifyAdmin = (context) => {
    if (!context.auth) {
        throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
    }
    if (!context.auth.token || context.auth.token.admin !== true) {
        throw new HttpsError('permission-denied', 'Droits d\'administrateur requis pour réaliser cette action.');
    }
};

// Helper : Arrondi sécurisé des Lames à 2 décimales (supporte les multiplicateurs décimaux ex: x1.01)
function roundLames(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
}

// Helper : Cache météo serveur (15 min par zone ~11km) pour vérifier le bonus météo x1.5 côté serveur
const _serverWeatherCache = new Map();
async function verifyWeatherBoostServerSide(location) {
    if (!location || location.latitude === undefined || location.longitude === undefined) {
        return { verified: false, fallback: false };
    }
    const lat = Number(location.latitude);
    const lng = Number(location.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { verified: false, fallback: false };
    }
    const cacheKey = `${lat.toFixed(1)},${lng.toFixed(1)}`;
    const now = Date.now();
    const cached = _serverWeatherCache.get(cacheKey);
    if (cached && (now - cached.ts) < 15 * 60 * 1000) {
        return { verified: cached.isBadWeather, fallback: false };
    }
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}&current_weather=true`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (!resp.ok) return { verified: false, fallback: true };
        const json = await resp.json();
        const cw = json?.current_weather;
        if (!cw) return { verified: false, fallback: true };
        const code = Number(cw.weathercode ?? 0);
        const temp = Number(cw.temperature ?? 20);
        const wind = Number(cw.windspeed ?? 0);
        const isBadWeather = code >= 51 || code === 45 || code === 48 || temp < 2.0 || temp > 32.0 || wind > 30.0;
        _serverWeatherCache.set(cacheKey, { isBadWeather, ts: now });
        // Nettoyer le cache si trop grand
        if (_serverWeatherCache.size > 500) {
            const firstKey = _serverWeatherCache.keys().next().value;
            _serverWeatherCache.delete(firstKey);
        }
        return { verified: isBadWeather, fallback: false };
    } catch (err) {
        console.warn('⚠️ [WEATHER] Impossible de vérifier la météo côté serveur:', err.message);
        return { verified: false, fallback: true };
    }
}

// Helper : Évaluation centralisée des 12 badges d'accomplissement officiels (10 initiaux + 2 nouveaux : streak_master & five_hundred_km)
function evaluateAllBadges({
    totalDistanceKm = 0,
    totalTrips = 0,
    totalCalories = 0,
    friendCount = 0,
    currentLevel = 1,
    isVip = false,
    consecutiveLogins = 0,
    existingBadges = []
}) {
    const badgeSet = new Set(Array.isArray(existingBadges) ? existingBadges : []);
    const newlyUnlocked = [];
    function checkBadge(badgeId, condition) {
        if (condition && !badgeSet.has(badgeId)) {
            badgeSet.add(badgeId);
            newlyUnlocked.push(badgeId);
        }
    }
    checkBadge('first_km', totalDistanceKm >= 1.0);
    checkBadge('endurance_10km', totalDistanceKm >= 10.0);
    checkBadge('marathon', totalDistanceKm >= 42.0);
    checkBadge('hundred_km', totalDistanceKm >= 100.0);
    checkBadge('five_hundred_km', totalDistanceKm >= 500.0);
    checkBadge('fifty_trips', totalTrips >= 50);
    checkBadge('hundred_trips', totalTrips >= 100);
    checkBadge('burn_thousand_calories', totalCalories >= 1000);
    checkBadge('social_butterfly', friendCount >= 10);
    checkBadge('streak_master', consecutiveLogins >= 15);
    checkBadge('level_master', currentLevel >= 50);
    checkBadge('vip_member', isVip === true);

    return {
        allBadges: Array.from(badgeSet),
        newlyUnlocked
    };
}

// Helper : Calcul du Niveau Serveur (source unique de vérité)
function calculateLevelFromLame(totalLameEarned) {
    let currentLevel = 1;
    let lameNeeded = 500;
    let totalForLevel = 0;
    const safeTotal = Math.max(0, Number(totalLameEarned) || 0);
    while (safeTotal >= totalForLevel + lameNeeded && currentLevel < 50) {
        totalForLevel += lameNeeded;
        currentLevel++;
        lameNeeded = Math.round(lameNeeded * 1.20);
    }
    return currentLevel;
}

        // Helper : Calcul du Niveau Serveur et Promotion VIP automatique (Niveau 30+)
        function checkAndApplyVipStatus(totalLameEarned, updateObject) {
            const currentLevel = calculateLevelFromLame(totalLameEarned);
            if (updateObject && typeof updateObject === 'object') {
                updateObject.current_level = currentLevel;
                if (currentLevel >= 30) {
                    updateObject.is_vip = true;
                }
            }
            return currentLevel;
        }

        // Helper : Normalisation des noms d'enseignes pour vérification anti-fraude cashback
        function normalizeStoreName(name) {
            return String(name || '')
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
                .replace(/[^a-z0-9]/g, '');
        }

        // Helper : Parse une date extraite d'un ticket (JJ/MM/AAAA, JJ-MM-AA, AAAA-MM-JJ) -> { year, month, day } ou null
        function parseReceiptDate(dateStr) {
            if (!dateStr || typeof dateStr !== 'string') return null;
            const trimmed = dateStr.trim();
            // Format JJ/MM/AAAA, JJ-MM-AAAA, JJ.MM.AAAA ou JJ/MM/AA
            let m = trimmed.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
            let day, month, year;
            if (m) {
                day = parseInt(m[1], 10);
                month = parseInt(m[2], 10);
                year = parseInt(m[3], 10);
                if (year < 100) year += 2000;
            } else {
                // Format ISO AAAA-MM-JJ ou AAAA/MM/JJ
                m = trimmed.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})$/);
                if (!m) return null;
                year = parseInt(m[1], 10);
                month = parseInt(m[2], 10);
                day = parseInt(m[3], 10);
            }
            if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
                return null;
            }
            const d = new Date(Date.UTC(year, month - 1, day));
            if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
                return null;
            }
            return {
                year,
                month,
                day,
                iso: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
                utcMidnightMs: d.getTime()
            };
        }

        // Helper : Vérification de la validité de la série de connexion (nextLevelBoost)
        function getEffectiveStreakMultiplier(userData, statsData) {
            const lastLoginTimestamp = statsData?.last_login_date || userData?.last_login_date;
            const storedBoost = Number(statsData?.next_level_boost ?? userData?.next_level_boost ?? 1.0) || 1.0;
            if (!lastLoginTimestamp || typeof lastLoginTimestamp.toDate !== 'function') {
                return { multiplier: 1.0, expired: storedBoost > 1.0 };
            }
            const now = new Date();
            const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
            const lastDate = lastLoginTimestamp.toDate();
            const lastUtc = Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth(), lastDate.getUTCDate());
            const diffDays = Math.floor((todayUtc - lastUtc) / (1000 * 60 * 60 * 24));
            if (diffDays > 1) {
                return { multiplier: 1.0, expired: true };
            }
            return { multiplier: Math.min(1.5, Math.max(1.0, storedBoost)), expired: false };
        }

        // Helper d'échappement HTML pour prévenir toute injection dans les e-mails transactionnels
        const esc = (s) => String(s || '').replace(/[&<>"']/g, c => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[c]));

        // Protection anti-abus / fermes de comptes (Item 137)
        const verifyEmailVerified = async (context) => {
            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            if (process.env.FUNCTIONS_EMULATOR === 'true' || process.env.FIREBASE_AUTH_EMULATOR_HOST) return;
            if (context.auth.token && context.auth.token.email_verified === true) {
                return;
            }
            // Fallback live sur Firebase Auth au cas où le JWT client (mis en cache jusqu'à 1h) n'aurait pas encore été rafraîchi
            try {
                const userRecord = await admin.auth().getUser(context.auth.uid);
                if (userRecord && userRecord.emailVerified === true) {
                    return;
                }
            } catch (err) {
                console.warn(`⚠️ Impossible de vérifier emailVerified via Auth Admin pour ${context.auth.uid}:`, err.message);
            }
            throw new HttpsError('failed-precondition', 'Veuillez vérifier votre adresse e-mail avant de réclamer des gains ou des récompenses.');
        };

        // ════════════════════════════════════════════════════════════════════════════
        // 🔔 GESTIONNAIRE DE NOTIFICATIONS (PUSH FCM + IN-APP)
        // ════════════════════════════════════════════════════════════════════════════
        async function sendNotification(userId, title, body, data = {}) {
            if (!userId) return;
            try {
                // 1. Enregistrement dans la boîte de notifications Firestore de l'utilisateur (In-App)
                await admin.firestore().collection('users').doc(userId).collection('notifications').add({
                    title: title,
                    body: body,
                    data: data,
                    read: false,
                    created_at: admin.firestore.FieldValue.serverTimestamp()
                });

                // 2. Envoi Push Notification FCM si l'utilisateur possède un jeton
                const userDoc = await admin.firestore().collection('users').doc(userId).get();
                if (userDoc.exists) {
                    const userData = userDoc.data() || {};
                    const fcmToken = userData.fcm_token || userData.fcmToken;
                    if (fcmToken) {
                        const messagePayload = {
                            token: fcmToken,
                            notification: {
                                title: title,
                                body: body,
                            },
                            data: Object.fromEntries(
                                Object.entries(data).map(([k, v]) => [k, String(v ?? '')])
                            )
                        };
                        await admin.messaging().send(messagePayload);
                        console.log(`📲 [NOTIF] Notification Push envoyée avec succès à ${userId} ("${title}")`);
                    }
                }
            } catch (err) {
                console.warn(`⚠️ [NOTIF] Échec envoi notification pour ${userId}:`, err.message);
            }
        }

        // ════════════════════════════════════════════════════════════════════════════
        // 🛡️ SECURE OCR - NVIDIA NIM (Llama 3.2 Vision)
        // ════════════════════════════════════════════════════════════════════════════
        // Remplace Document AI + Gemini par NVIDIA NIM (OCR + Analyse en une requête)
        // ════════════════════════════════════════════════════════════════════════════

        const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
        const NVIDIA_API_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';

        async function analyzeReceiptWithNvidia(base64Image, mimeType, storeName) {
            if (!NVIDIA_API_KEY) {
                console.warn("⚠️ NVIDIA_API_KEY absente. Reçu refusé par précaution.");
                return { valid: false, reason: 'Clé API NVIDIA non configurée sur le serveur.', extractedText: '', amount: null, storeNameFound: '' };
            }

            // Nettoyer le nom du magasin pour le prompt (en conservant les accents français / lettres Unicode)
            const safeStoreName = (storeName || 'Commerce').replace(/[^\p{L}\p{N}\s\-.'&]/gu, '').trim().substring(0, 50) || 'Commerce';

            const prompt = `Tu es un expert strict en vérification de tickets de caisse et en détection de fraude pour une application de cashback. Ton but est de valider l'authenticité du ticket et d'exclure toute tentative de falsification ou de triche.

Analyse l'image fournie qui est censée être un ticket de caisse du magasin : "${safeStoreName}".

ÉVALUATION STRICTE ET DÉTECTION DE TRICHE :
1. DÉTECTION DE TRICHE ET FALSIFICATION :
   - Inspecte minutieusement le document pour détecter toute altération : ratures, texte barré, annotations manuelles au stylo ou au feutre remplaçant du texte imprimé, collage ou photomontage.
   - Si le nom du magasin imprimé à l'origine semble avoir été rayé, masqué ou modifié manuellement (par ex. pour écrire ou faire croire qu'il s'agit de "${safeStoreName}"), marque IMMÉDIATEMENT le ticket comme INVALIDE (valid: false) avec une explication claire.
   - Rejette immédiatement les faux tickets, les notes manuscrites, les captures d'écran d'applications ou d'autres écrans de téléphone, et les images tronquées ne montrant pas un vrai ticket.

2. CORRESPONDANCE DU MAGASIN :
   - Identifie le nom officiel de l'enseigne imprimé sur le ticket ("storeNameFound").
   - Il doit correspondre clairement à "${safeStoreName}". Si le ticket provient d'une autre enseigne (ex: ticket Carrefour pour une visite Auchan), c'est un REJET IMMÉDIAT (valid: false).

3. MONTANT TOTAL TTC :
   - Extrais le montant total payé TTC (Total, Net à payer, Total TTC). Ce montant doit être supérieur à 0 et clairement imprimé sur le reçu (pas ajouté à la main).

4. DATE DU TICKET :
   - Une date de transaction doit être visible sur le ticket.

Tu dois répondre EXCLUSIVEMENT avec un objet JSON valide (aucun texte avant ou après, aucune balise markdown comme \`\`\`json).

Format de réponse JSON strict :
{
  "valid": true ou false,
  "reason": "Si valid est false, explique PRÉCISÉMENT et en une phrase claire pourquoi (ex: 'Le nom du magasin semble avoir été raturé ou modifié manuellement', 'Le ticket provient de X au lieu de Y', 'Montant total introuvable ou illisible'). Si valid est true, mets 'OK'.",
  "extractedText": "Le texte brut extrait du ticket (concentre-toi sur l'en-tête avec le nom du magasin et le pied de page avec le total)",
  "storeNameFound": "Le nom exact du magasin tel qu'il apparaît sur le ticket (ou 'Inconnu')",
  "amount": nombre_decimal (ex: 15.50) ou null si introuvable,
  "date": "Date trouvée au format JJ/MM/AAAA ou null",
  "time": "Heure trouvée au format HH:MM ou null",
  "receiptNumber": "Numéro de ticket, facture ou transaction si visible sur le ticket, sinon null",
  "isReceipt": true ou false
}

Règles absolues :
- Si le ticket semble falsifié, altéré ou si le magasin ne correspond pas, valid DOIT être false et reason DOIT le mentionner explicitement.
- Ne sois pas indulgent. En cas de doute sur l'authenticité ou le magasin, rejette (valid: false).
- Ne génère AUCUN texte en dehors du JSON.`;

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 60000);

            try {
                const response = await fetch(NVIDIA_API_URL, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${NVIDIA_API_KEY}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        model: 'meta/llama-3.2-11b-vision-instruct',
                        messages: [
                            {
                                role: 'user',
                                content: [
                                    { type: 'text', text: prompt },
                                    {
                                        type: 'image_url',
                                        image_url: {
                                            url: `data:${mimeType};base64,${base64Image}`
                                        }
                                    }
                                ]
                            }
                        ],
                        max_tokens: 1024,
                        temperature: 0.0 // Température à 0 pour une réponse déterministe et stricte
                    }),
                    signal: controller.signal
                });

                if (!response.ok) {
                    console.error(`❌ Erreur NVIDIA API: ${response.status}`);
                    return { valid: false, technicalError: true, reason: 'Service d\'analyse indisponible ou erreur serveur.', extractedText: '', amount: null, storeNameFound: '' };
                }

                const data = await response.json();
                const responseText = data?.choices?.[0]?.message?.content || '';

                // --- PARSING JSON ROBUSTE ---
                // 1. Enlever les balises markdown ```json ... ``` si l'IA en ajoute quand même
                let cleanedText = responseText.trim().replace(/^```json\s*/i, '').replace(/```\s*$/i, '');

                // 2. Extraire uniquement le bloc JSON si du texte parasite existe avant/après
                const firstBrace = cleanedText.indexOf('{');
                const lastBrace = cleanedText.lastIndexOf('}');

                if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
                    cleanedText = cleanedText.substring(firstBrace, lastBrace + 1);
                }

                let parsed;
                try {
                    parsed = JSON.parse(cleanedText);
                } catch (jsonErr) {
                    console.error("❌ Échec parsing JSON NVIDIA. Réponse brute:", cleanedText);
                    return {
                        valid: false,
                        reason: 'Erreur de format de la réponse de l\'IA. Veuillez réessayer avec une image plus nette.',
                        extractedText: '',
                        amount: null,
                        storeNameFound: ''
                    };
                }

                // Validation stricte des champs (avec tolérance string -> number pour le montant)
                const isValid = (parsed.valid === true && parsed.isReceipt === true);
                const reason = (parsed.reason && parsed.reason.trim().length > 0)
                    ? parsed.reason
                    : (isValid ? 'OK' : 'Le ticket ne respecte pas les critères de validation (magasin, authenticité ou montant).');

                const parsedAmount = typeof parsed.amount === 'number'
                    ? parsed.amount
                    : (typeof parsed.amount === 'string'
                        ? parseFloat(parsed.amount.replace(',', '.').replace(/[^0-9.]/g, ''))
                        : NaN);
                const finalAmount = (!isNaN(parsedAmount) && parsedAmount > 0) ? parsedAmount : null;

                return {
                    valid: isValid,
                    reason: reason,
                    extractedText: parsed.extractedText || '',
                    storeNameFound: parsed.storeNameFound || 'Inconnu',
                    amount: finalAmount,
                    date: parsed.date || null,
                    time: parsed.time || null,
                    receiptNumber: parsed.receiptNumber || parsed.receipt_number || null
                };

            } catch (err) {
                if (err.name === 'AbortError') {
                    console.error("⏱️ Timeout requête NVIDIA NIM (60s)");
                    return { valid: false, technicalError: true, reason: 'Délai d\'attente dépassé lors de l\'analyse du ticket. Veuillez réessayer.', extractedText: '', amount: null, storeNameFound: '' };
                }
                console.error("❌ Erreur critique NVIDIA NIM:", err.message);
                return { valid: false, technicalError: true, reason: 'Erreur de connexion au service d\'analyse.', extractedText: '', amount: null, storeNameFound: '' };
            } finally {
                clearTimeout(timeoutId);
            }
        }

        exports.processReceiptOCR = onCall({ memory: '1GiB', timeoutSeconds: 120 }, async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🛡️ [SECURE] processReceiptOCR via NVIDIA NIM");

            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            await verifyEmailVerified(context);

            const imageBase64 = data.imageBase64;
            const mimeType = data.mimeType || 'image/jpeg';
            const rawStoreName = data.storeName || '';
            const storeId = (typeof data.storeId === 'string' && data.storeId.trim().length > 0) ? data.storeId.trim() : null;
            const challengeId = (typeof data.challengeId === 'string' && data.challengeId.trim().length > 0) ? data.challengeId.trim() : null;
            const safeStoreName = rawStoreName.replace(/[^\p{L}\p{N}\s\-.'&]/gu, '').trim().substring(0, 50) || 'Commerce';

            if (!challengeId && !storeId) {
                throw new HttpsError('invalid-argument', 'Identifiant du magasin (storeId) requis pour le scan de ticket cashback.');
            }

            // Sécurité : Résoudre le vrai nom du magasin côté serveur depuis Firestore si storeId est fourni
            let resolvedStoreName = rawStoreName;
            if (storeId) {
                const storeSnap = await admin.firestore().collection('stores').doc(storeId).get();
                if (storeSnap.exists && storeSnap.data()?.name) {
                    resolvedStoreName = String(storeSnap.data().name);
                } else if (!challengeId) {
                    throw new HttpsError('not-found', 'Magasin introuvable dans la base de données.');
                }
            }
            const safeStoreName = resolvedStoreName.replace(/[^\p{L}\p{N}\s\-.'&]/gu, '').trim().substring(0, 50) || 'Commerce';

            if (!imageBase64) {
                throw new HttpsError('invalid-argument', 'Image base64 manquante');
            }

            // Limite inline de l'API NVIDIA : ~180 000 caractères base64
            if (imageBase64.length > 180000) {
                throw new HttpsError('invalid-argument', 'Image trop volumineuse pour l\'analyse IA. Reprenez la photo du ticket de plus près.');
            }

            const userId = context.auth.uid;
            const statsRef = admin.firestore().collection('user_stats').doc(userId);
            const now = Date.now();

            // Anti-spam : 30 secondes entre chaque scan
            await admin.firestore().runTransaction(async (transaction) => {
                const statsDoc = await transaction.get(statsRef);
                const statsData = statsDoc.exists ? statsDoc.data() : {};
                const lastOcrTime = statsData.last_ocr_timestamp;

                if (lastOcrTime && (now - lastOcrTime.toMillis()) < 30000) {
                    const remainingSec = Math.ceil((30000 - (now - lastOcrTime.toMillis())) / 1000);
                    throw new HttpsError('resource-exhausted', `Patientez ${remainingSec}s avant un nouveau scan.`);
                }

                transaction.set(statsRef, {
                    last_ocr_timestamp: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
            });

            try {
                console.log(`📸 Analyse NVIDIA NIM pour "${safeStoreName}"`);

                // Appel à NVIDIA NIM (OCR + Analyse en une requête)
                const analysis = await analyzeReceiptWithNvidia(imageBase64, mimeType, safeStoreName);

                // Si l'appel NVIDIA a échoué pour une erreur technique (timeout/réseau/5xx),
                // ne pas pénaliser l'utilisateur avec le cooldown de 30s.
                if (analysis.technicalError === true) {
                    await statsRef.set({
                        last_ocr_timestamp: admin.firestore.FieldValue.delete(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true }).catch(() => {});
                }

                console.log(`✅ Analyse terminée. Valid: ${analysis.valid}, Montant: ${analysis.amount}`);

                // Création du jeton de validation si valide
                let receiptToken = null;
                let challengeProofVerified = false;
                if (analysis.valid) {
                    receiptToken = crypto.randomBytes(16).toString('hex');
                    const imageHash = crypto.createHash('sha256').update(imageBase64).digest('hex');
                    const expiresAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + 5 * 60 * 1000));
                    const ocrDocRef = admin.firestore().collection('ocr_validations').doc(receiptToken);

                    if (challengeId) {
                        // Vérification de la fraîcheur de la date du ticket pour les défis également
                        const parsedChallengeDate = parseReceiptDate(analysis.date);
                        if (!parsedChallengeDate) {
                            throw new HttpsError('invalid-argument', 'Date du ticket introuvable ou illisible. Veuillez reprendre une photo montrant clairement la date.');
                        }
                        const todayParisStr = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
                        const [tYear, tMonth, tDay] = todayParisStr.split('-').map(Number);
                        const todayParisMidnightMs = Date.UTC(tYear, tMonth - 1, tDay);
                        const ageDays = Math.round((todayParisMidnightMs - parsedChallengeDate.utcMidnightMs) / (24 * 60 * 60 * 1000));
                        if (ageDays < -1) {
                            throw new HttpsError('invalid-argument', 'La date figurant sur le ticket est invalide (date future).');
                        }
                        if (ageDays > 2) {
                            throw new HttpsError('failed-precondition', `Ce ticket date du ${analysis.date} et est trop ancien pour valider ce défi (limite : 48h).`);
                        }

                        // Empreinte déterministe anti-rejeu (empêche de re-photographier le même ticket physique)
                        const cCleanDate = parsedChallengeDate.iso;
                        const cCleanTime = (analysis.time || '').toString().replace(/[^0-9]/g, '');
                        const cReceiptNum = (analysis.receiptNumber || '').toString().replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                        const cAmount = Number(analysis.amount || 0).toFixed(2);
                        const cKey = cReceiptNum
                            ? `num_${cReceiptNum}`
                            : (cCleanTime ? `dt_${cCleanDate}_${cCleanTime}` : `d_${cCleanDate}`);
                        const cReceiptHash = crypto.createHash('sha256')
                            .update(`${storeId || safeStoreName.toLowerCase()}_${cAmount}_${cKey}`)
                            .digest('hex');

                        // Flux défi avec preuve d'achat : valider et consommer la preuve côté serveur immédiatement
                        // pour éviter l'expiration du jeton (5 min) avant le clic sur "Récupérer la récompense".
                        const proofClaimRef = admin.firestore().collection('challenge_proof_claims').doc(`img_${imageHash}`);
                        const proofHashClaimRef = admin.firestore().collection('challenge_proof_claims').doc(`rcpt_${cReceiptHash}`);
                        const cashbackImgClaimRef = admin.firestore().collection('cashback_claims').doc(`img_${imageHash}`);
                        const userChallengeRef = admin.firestore().collection('user_challenges').doc(`${userId}_${challengeId}`);

                        await admin.firestore().runTransaction(async (transaction) => {
                            const proofClaimDoc = await transaction.get(proofClaimRef);
                            if (proofClaimDoc.exists) {
                                throw new HttpsError('already-exists', 'Cette photo de ticket de caisse a déjà été utilisée pour un défi.');
                            const [proofClaimDoc, proofHashClaimDoc, cashbackImgDoc] = await Promise.all([
                                transaction.get(proofClaimRef),
                                transaction.get(proofHashClaimRef),
                                transaction.get(cashbackImgClaimRef)
                            ]);
                            if (proofClaimDoc.exists || proofHashClaimDoc.exists) {
                                throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été utilisé pour un défi.');
                            }
                            if (cashbackImgDoc.exists) {
                                throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été utilisé pour du cashback.');
                            }

                            transaction.set(ocrDocRef, {
                                user_id: userId,
                                store_id: storeId,
                                store_name: safeStoreName,
                                extracted_text: analysis.extractedText,
                                extracted_amount: analysis.amount,
                                extracted_date: analysis.date,
                                extracted_time: analysis.time || null,
                                extracted_receipt_number: analysis.receiptNumber || null,
                                image_hash: imageHash,
                                store_name_found: analysis.storeNameFound,
                                created_at: admin.firestore.FieldValue.serverTimestamp(),
                                expires_at: expiresAt,
                                used: true,
                                used_for_challenge_id: challengeId,
                                claimed_at: admin.firestore.FieldValue.serverTimestamp()
                            });

                            transaction.set(proofClaimRef, {
                                user_id: userId,
                                challenge_id: challengeId,
                                store_id: storeId,
                                receipt_token: receiptToken,
                                created_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                            transaction.set(proofHashClaimRef, {
                                user_id: userId,
                                challenge_id: challengeId,
                                store_id: storeId,
                                receipt_token: receiptToken,
                                created_at: admin.firestore.FieldValue.serverTimestamp()
                            });

                            transaction.set(userChallengeRef, {
                                user_id: userId,
                                challenge_id: challengeId,
                                proof_verified: true,
                                proof_verified_at: admin.firestore.FieldValue.serverTimestamp(),
                                verified_proof_count: admin.firestore.FieldValue.increment(1),
                                last_verified_receipt_token: receiptToken
                            }, { merge: true });
                        });

                        challengeProofVerified = true;
                        console.log(`🔑 Preuve défi validée côté serveur pour ${challengeId} (jeton: ${receiptToken})`);
                    } else {
                        await ocrDocRef.set({
                            user_id: userId,
                            store_id: storeId,
                            store_name: safeStoreName,
                            extracted_text: analysis.extractedText,
                            extracted_amount: analysis.amount,
                            extracted_date: analysis.date,
                            extracted_time: analysis.time || null,
                            extracted_receipt_number: analysis.receiptNumber || null,
                            image_hash: imageHash,
                            store_name_found: analysis.storeNameFound,
                            created_at: admin.firestore.FieldValue.serverTimestamp(),
                            expires_at: expiresAt,
                            used: false
                        });
                        console.log(`🔑 Jeton généré : ${receiptToken}`);
                    }
                }

                return {
                    success: true,
                    receiptToken: receiptToken,
                    proofVerified: challengeProofVerified,
                    text: analysis.extractedText,
                    valid: analysis.valid,
                    reason: analysis.reason,
                    amount: analysis.amount,
                    date: analysis.date,
                    storeNameFound: analysis.storeNameFound,
                    confidence: 0.95
                    confidence: analysis.valid ? 0.95 : 0.0
                };

            } catch (error) {
                if (error instanceof HttpsError) throw error;
                console.error("❌ Erreur NVIDIA NIM:", error.message);
                throw new HttpsError('internal', 'Erreur d\'analyse. Veuillez réessayer.');
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🛡️ ARCHITECTURE SÉCURISÉE (SERVER-AUTHORITATIVE FUNCTIONS)
        // ════════════════════════════════════════════════════════════════════════════

        // --- FONCTION 4 : VALIDATION SERVEUR DES TRAJETS & ATTRIBUTION DES LAMES (ENRICHI) ---
        exports.validateTrip = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🚀 [START] validateTrip appelée");

            // VÉRIFICATION D'AUTHENTIFICATION RENFORCÉE & EMAIL VÉRIFIÉ (Item 137)
            if (!context.auth || !context.auth.uid) {
                console.warn("⚠️ [AUTH] Requête rejetée : context.auth est null. Le client n'a pas envoyé de token valide (token expiré ou utilisateur déconnecté).");
                throw new HttpsError('unauthenticated', 'Session expirée. Veuillez vous reconnecter dans l\'application.');
            }
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const source = data.source || 'Trajet';
            const challengeId = data.challengeId || null;
            const tripId = data.tripId || null; // 🆕 L'ID du document trip_logs
            const storeId = data.storeId || null;

            // 🚨 FIX SÉCURITÉ : Pas de passe-droit client pour des bonus arbitraires via le nom de la source
            // Les bonus d'envergure (ex: Super Défi 5000 Lames) doivent être validés par claimSuperChallengeBonus

            // tripId ou données GPS obligatoires pour les trajets normaux (hors défis vérifiés)
            if (!challengeId && !tripId) {
                if (!data.distanceMeters || !data.durationSeconds) {
                    throw new HttpsError('invalid-argument', 'ID de trajet manquant ET données GPS incomplètes.');
                }
                console.warn(`⚠️ Validation de trajet sans tripId explicite pour ${userId}, fallback sur données GPS.`);
            }

            const rawMode = (data.travelMode || 'walking').toString().toLowerCase();
            const travelMode = rawMode.includes('transit') ? 'transit' : (rawMode.includes('bicycling') || rawMode.includes('bike') ? 'bicycling' : 'walking');
            const cheatDetected = data.cheatDetected || false;
            const cheatReason = data.cheatReason || null;
            const startLocation = data.startLocation || null;
            const endLocation = data.endLocation || null;

            // Validation des défis
            let isVerifiedChallenge = false;
            let challengeReward = 0;
            let challengeRequiresReceipt = false;
            const receiptToken = (typeof data.receiptToken === 'string' && data.receiptToken.trim().length > 0)
                ? data.receiptToken.trim()
                : null;

            if (challengeId) {
                if (challengeId.startsWith('poi_')) {
                    // Défi local POI : vérification STRICTE de la position GPS utilisateur par rapport au lieu (toujours exigée)
                    const userLoc = data.userLocation || data.endLocation;
                    const poiLoc = data.poiLocation;
                    if (!userLoc || !poiLoc || userLoc.latitude === undefined || poiLoc.latitude === undefined) {
                        throw new HttpsError('invalid-argument', 'Coordonnées GPS utilisateur et POI obligatoires pour valider un défi de lieu.');
                    }

                    const lat1 = Number(userLoc.latitude);
                    const lon1 = Number(userLoc.longitude);
                    const lat2 = Number(poiLoc.latitude);
                    const lon2 = Number(poiLoc.longitude);
                    if (isNaN(lat1) || isNaN(lon1) || isNaN(lat2) || isNaN(lon2)) {
                        throw new HttpsError('invalid-argument', 'Coordonnées GPS invalides pour le défi de lieu.');
                    }
                    const R = 6371e3; // mètres
                    const φ1 = lat1 * Math.PI / 180;
                    const φ2 = lat2 * Math.PI / 180;
                    const Δφ = (lat2 - lat1) * Math.PI / 180;
                    const Δλ = (lon2 - lon1) * Math.PI / 180;
                    const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
                        Math.cos(φ1) * Math.cos(φ2) *
                        Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
                    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
                    const distM = R * c;

                    if (distM > 150.0) {
                        console.warn(`⚠️ [ANTI-TRICHE POI] Utilisateur ${userId} trop éloigné du POI (${distM.toFixed(1)}m > 150m)`);
                        throw new HttpsError('permission-denied', `Vous êtes trop éloigné du lieu du défi (${Math.round(distM)}m). Rapprochez-vous pour valider.`);
                    }

                    challengeReward = Math.min(Math.round(data.amountToAdd || 0), 500);
                    isVerifiedChallenge = true;
                } else {
                    const challengeDoc = await admin.firestore().collection('challenges').doc(challengeId).get();
                    if (challengeDoc.exists && challengeDoc.data().active !== false) {
                        isVerifiedChallenge = true;
                        const cData = challengeDoc.data();
                        challengeReward = Math.round(cData.reward_lame ?? cData.reward ?? 0);
                        if (challengeReward <= 0) {
                            throw new HttpsError('invalid-argument', 'Récompense du défi non valide.');
                        }
                        const cType = String(cData.type || cData.challenge_type || '').trim();
                        if (cType === 'purchaseScanProof' || cType === 'partnerStoreVisit' || cData.requires_receipt === true) {
                            challengeRequiresReceipt = true;
                        }
                    } else {
                        throw new HttpsError('not-found', 'Défi introuvable ou expiré.');
                    }
                }

                    const clientChallengeType = String(data.challengeType || '').trim();
                    if (clientChallengeType === 'purchaseScanProof' || clientChallengeType === 'partnerStoreVisit') {
                        challengeRequiresReceipt = true;
                    }
                }

                // Plafonnement du montant (support des Lames décimales à 2 chiffres)
                let amountToAdd = roundLames(data.amountToAdd || 0);
                if (isVerifiedChallenge) {
                    if (challengeId && challengeId.startsWith('poi_')) {
                        if (amountToAdd <= 0) {
                            throw new HttpsError('invalid-argument', 'Montant de Lames pour le défi POI invalide.');
                        }
                        if (amountToAdd > 500) {
                            console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Récompense défi POI anormalement élevée (${amountToAdd}) par ${userId}`);
                            throw new HttpsError('permission-denied', 'Montant de récompense défi POI trop élevé (maximum 500 Lames autorisées).');
                        }
                    } else {
                        if (amountToAdd > challengeReward) {
                            if (amountToAdd > challengeReward * 3.0) {
                                console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Récompense de défi anormalement élevée (${amountToAdd} > ${challengeReward * 3.0}) par ${userId}`);
                                throw new HttpsError('permission-denied', 'Récompense de défi anormalement élevée (triche détectée).');
                            }
                        } else {
                            amountToAdd = challengeReward; // Sécurité : on ne peut pas recevoir moins que la base
                        }
                    }
                }

                // Vérification météo côté serveur AVANT la transaction Firestore (pas d'appel réseau dans la transaction)
                let serverVerifiedWeatherMult = 1.0;
                if (!isVerifiedChallenge && data.weatherBoost === true) {
                    const weatherLoc = endLocation || startLocation || data.userLocation || null;
                    const weatherCheck = await verifyWeatherBoostServerSide(weatherLoc);
                    if (weatherCheck.verified) {
                        serverVerifiedWeatherMult = 1.5;
                    } else if (weatherCheck.fallback) {
                        // Open-Meteo temporairement indisponible : tolérance au client pour ne pas pénaliser l'utilisateur
                        serverVerifiedWeatherMult = 1.5;
                    } else {
                        console.warn(`⚠️ [ANTI-TRICHE MÉTÉO] weatherBoost refusé côté serveur pour ${userId}`);
                        serverVerifiedWeatherMult = 1.0;
                    }
                }

                if (amountToAdd <= 0) {
                    throw new HttpsError('invalid-argument', 'Montant de Lames invalide.');
                }

                // 🛡️ ANTI-TRICHE 1 : Si le client a déjà détecté une triche, on rejette immédiatement
                if (cheatDetected && !isVerifiedChallenge) {
                    console.warn(`⚠️ [ANTI-TRICHE CLIENT] Trajet rejeté (${cheatReason}) par ${userId}`);
                    throw new HttpsError('permission-denied', `Trajet invalide : ${cheatReason}`);
                }

                // Anti-triche 2 : Plafond max absolu de Lames par trajet (1500 pour trajets, 3000 pour défis vérifiés)
                // Plafonnement silencieux plutôt que rejet afin de ne pas pénaliser un long trajet vélo légitime avec multiplicateurs
                const maxCeiling = isVerifiedChallenge ? 3000 : 1500;
                if (amountToAdd > maxCeiling) {
                    console.warn(`⚠️ [PLAFOND] Montant de Lames plafonné (${amountToAdd} -> ${maxCeiling} Lames) pour ${userId} (source: ${source})`);
                    amountToAdd = maxCeiling;
                }

                const userRef = admin.firestore().collection('users').doc(userId);
                const statsRef = admin.firestore().collection('user_stats').doc(userId);
                let newlyUnlockedBadges = [];

                let newBalanceAfterTx = null;
                let newTotalEarnedAfterTx = null;

                try {
                    await admin.firestore().runTransaction(async (transaction) => {
                        const userDoc = await transaction.get(userRef);
                        const statsDoc = await transaction.get(statsRef);
                        if (!userDoc.exists) {
                            throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                        }
                        const statsData = statsDoc.exists ? statsDoc.data() : {};
                        let streakExpiredToReset = false;

                        let dbDistanceMeters = Number(data.distanceMeters || 0);
                        let dbDurationSeconds = Number(data.durationSeconds || 0);

                        // 🚨 FIX 1 & 3 : VÉRIFICATION SERVEUR DES DONNÉES EN BD (trip_logs)
                        let tripLogData = null;
                        if (tripId && !isVerifiedChallenge) {
                            const tripRef = userRef.collection('trip_logs').doc(tripId);
                            const tripDoc = await transaction.get(tripRef);
                            if (!tripDoc.exists) {
                                throw new HttpsError('not-found', 'Journal de trajet introuvable en base de données.');
                            }

                            tripLogData = tripDoc.data();
                            if (tripLogData.cheat_detected === true) {
                                throw new HttpsError('permission-denied', 'Trajet marqué comme triché par le système.');
                            }
                            if (tripLogData.validation_status === 'validated') {
                                throw new HttpsError('already-exists', 'Ce trajet a déjà été validé.');
                            }

                            // Récupération stricte depuis la BD pour les calculs anti-triche
                            dbDistanceMeters = Number(tripLogData.actual_distance_meters ?? dbDistanceMeters);
                            dbDurationSeconds = Number(tripLogData.actual_duration_seconds ?? dbDurationSeconds);

                            // Anti-triche : Vérification de la durée réelle écoulée depuis le début du trajet
                            if (tripLogData.started_at) {
                                const startedAtMs = tripLogData.started_at.toMillis ? tripLogData.started_at.toMillis() : new Date(tripLogData.started_at).getTime();
                                if (!isNaN(startedAtMs)) {
                                    const nowMs = Date.now();
                                    const realElapsedSeconds = Math.max(0, (nowMs - startedAtMs) / 1000);
                                    // Tolérance de 30% pour légères désynchronisations réseau
                                    if (dbDurationSeconds > 30 && realElapsedSeconds < dbDurationSeconds * 0.7) {
                                        console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Durée déclarée (${dbDurationSeconds}s) bien supérieure au temps réel écoulé (${realElapsedSeconds.toFixed(0)}s) pour ${userId}`);
                                        throw new HttpsError('permission-denied', "Durée de trajet incohérente avec l'horodatage de début.");
                                    }
                                }
                            }

                            // Anti-triche : Distance déclarée vs distance estimée à l'origine
                            const estDist = Number(tripLogData.estimated_distance_meters || 0);
                            if (estDist > 500 && dbDistanceMeters > estDist * 3.0) {
                                console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Distance déclarée (${dbDistanceMeters}m) anormalement supérieure à l'estimation (${estDist}m) pour ${userId}`);
                                throw new HttpsError('permission-denied', "Distance déclarée incohérente avec l'itinéraire prévu.");
                            }
                        }

                        // Validation physique et cohérence pour tout trajet classique (avec ou sans tripId)
                        if (!isVerifiedChallenge) {
                            if (dbDistanceMeters <= 0) {
                                throw new HttpsError('invalid-argument', 'Distance de trajet invalide.');
                            }

                            // Validation Physique Serveur
                            if (dbDurationSeconds > 0) {
                                const speedKmh = (dbDistanceMeters / 1000) / (dbDurationSeconds / 3600);
                                const maxPhysicalSpeed = travelMode === 'bicycling' ? 70.0 : (travelMode === 'transit' ? 140.0 : 35.0);
                                const maxPhysicalSpeed = travelMode === 'bicycling' ? 70.0 : (travelMode === 'transit' ? 160.0 : 35.0);

                                if (speedKmh > maxPhysicalSpeed) {
                                    console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Vitesse physiquement impossible: ${speedKmh.toFixed(1)} km/h en ${travelMode} par ${userId}`);
                                    throw new HttpsError('permission-denied', `Vitesse physiquement impossible détectée (${speedKmh.toFixed(1)} km/h). Trajet rejeté.`);
                                }
                            }

                            // Lecture éventuelle du multiplicateur sponsorisé du magasin (lame_point_multiplier)
                            let storeMultiplier = 1.0;
                            if (storeId) {
                                const storeSnap = await transaction.get(admin.firestore().collection('stores').doc(storeId));
                                if (storeSnap.exists) {
                                    const rawMult = Number(storeSnap.data()?.lame_point_multiplier ?? 1.0);
                                    if (!isNaN(rawMult) && rawMult >= 1.0 && rawMult <= 5.0) {
                                        storeMultiplier = rawMult;
                                    }
                                }
                            }

                            // Multiplicateur de boost boutique actif (active_boost_multiplier)
                            const preUserData = userDoc.data() || {};
                            let activeShopBoost = 1.0;
                            if (preUserData.active_boost_multiplier && preUserData.active_boost_expires_at) {
                                const boostExpMs = typeof preUserData.active_boost_expires_at.toMillis === 'function'
                                    ? preUserData.active_boost_expires_at.toMillis()
                                    : new Date(preUserData.active_boost_expires_at).getTime();
                                if (!isNaN(boostExpMs) && boostExpMs > Date.now()) {
                                    activeShopBoost = Math.min(3.0, Math.max(1.0, Number(preUserData.active_boost_multiplier) || 1.0));
                                }
                            }

                            // Recalcul serveur autoritaire du gain de Lames (anti-triche client)
                            const distanceKm = dbDistanceMeters / 1000.0;
                            const durationMin = Math.max(0, dbDurationSeconds / 60.0);
                            const rawElevation = Math.max(0, Number(data.elevationGainMeters || 0));
                            const cappedElevation = Math.min(rawElevation, distanceKm * 150.0);

                            let serverBaseScore = 0.0;
                            if (travelMode === 'walking') {
                                serverBaseScore = (distanceKm * 10.0) + (durationMin * 0.5) + (cappedElevation / 3.0);
                            } else if (travelMode === 'bicycling') {
                                serverBaseScore = (distanceKm * 6.0) + (durationMin * 0.2) + (cappedElevation / 5.0);
                            } else {
                                // Transit : estimation CO2 + temps + correspondances
                                serverBaseScore = (durationMin * 0.5) + (distanceKm * 4.5) + 15.0;
                            }

                            const streakInfo = getEffectiveStreakMultiplier(preUserData, statsData);
                            const weatherMult = serverVerifiedWeatherMult;
                            const preLevel = calculateLevelFromLame(preUserData.total_lame_earned || 0);
                            const levelMult = 1.0 + (preLevel * 0.01);
                            let preIsVip = preUserData.is_vip === true;
                            if (preIsVip && preLevel < 30 && preUserData.vip_expires_at) {
                                const vipExpMs = typeof preUserData.vip_expires_at.toMillis === 'function'
                                    ? preUserData.vip_expires_at.toMillis()
                                    : new Date(preUserData.vip_expires_at).getTime();
                                if (!isNaN(vipExpMs) && vipExpMs <= Date.now()) {
                                    preIsVip = false;
                                }
                            }
                            const vipMult = preIsVip ? 1.15 : 1.0;
                            const decayedAdPoints = computeDecayedAdPoints(statsData.ad_points ?? 0, statsData.last_ad_point_decay_time);
                            const adPointsMult = decayedAdPoints >= 10 ? 1.2 : 1.0;

                            const totalServerMult = weatherMult * streakInfo.multiplier * vipMult * levelMult * adPointsMult * storeMultiplier * activeShopBoost;
                            const serverComputedLames = Math.min(1500, Math.max(0.01, roundLames(serverBaseScore * totalServerMult)));

                            if (travelMode === 'transit') {
                                // Pour transit, plafonner au calcul serveur (+25% de marge pour correspondances multi-lignes)
                                const transitMax = Math.min(1500, Math.max(0.01, roundLames(serverBaseScore * totalServerMult * 1.25)));
                                amountToAdd = Math.min(amountToAdd, transitMax);
                            } else {
                                // Pour marche et vélo, le serveur fait foi (avec précision à 2 décimales)
                                amountToAdd = serverComputedLames;
                            }

                            // Si la série de connexion a expiré (> 1 jour sans claimDailyReward), on le note pour réinitialiser après les lectures
                            if (streakInfo.expired) {
                                streakExpiredToReset = true;
                            }
                        }

                            // Lecture atomique du jeton OCR (si fourni) AVANT toute écriture dans la transaction
                            let ocrRefToConsume = null;
                            let ocrRefCandidate = null;
                            let ocrDocCandidate = null;
                            if (isVerifiedChallenge && challengeRequiresReceipt && receiptToken) {
                                ocrRefCandidate = admin.firestore().collection('ocr_validations').doc(receiptToken);
                                ocrDocCandidate = await transaction.get(ocrRefCandidate);
                            }

                            // 🚨 FIX 3 : VÉRIFICATION QUE L'UTILISATEUR A BIEN COMMENCÉ LE DÉFI DANS user_challenges
                            if (isVerifiedChallenge && challengeId) {
                                const userChallengeRef = admin.firestore().collection('user_challenges').doc(`${userId}_${challengeId}`);
                                const userChallengeDoc = await transaction.get(userChallengeRef);
                                const validStatuses = ['inProgress', 'completedPendingReward', 'rewardClaimed'];

                                const isNewDailyChallengeAttempt = (ucData) => {
                                    const completedAtMs = ucData.completed_at?.toMillis ? ucData.completed_at.toMillis() : 0;
                                    if (completedAtMs <= 0 || ucData.status === 'rewardClaimed') return false;
                                    // Autoriser une nouvelle tentative si > 20h ou si le jour calendaire (Europe/Paris) a changé
                                    const nowMs = Date.now();
                                    if ((nowMs - completedAtMs) > 20 * 3600 * 1000) return true;
                                    const tz = 'Europe/Paris';
                                    const lastDay = new Date(completedAtMs).toLocaleDateString('fr-CA', { timeZone: tz });
                                    const today = new Date(nowMs).toLocaleDateString('fr-CA', { timeZone: tz });
                                    return lastDay !== today;
                                };

                                const verifyChallengeReceiptIfRequired = (ucData) => {
                                    if (!challengeRequiresReceipt) return;
                                    // 1. Preuve déjà vérifiée côté serveur par processReceiptOCR (ne dépend plus du TTL 5 min)
                                    if (ucData && ucData.proof_verified === true) {
                                        return;
                                    }
                                    // 2. Fallback rétro-compatible : jeton OCR éphémère fourni directement à validateTrip
                                    if (!receiptToken || !ocrDocCandidate || !ocrDocCandidate.exists) {
                                        throw new HttpsError('failed-precondition', 'Une preuve d\'achat valide est requise pour valider ce défi.');
                                    }
                                    const ocrData = ocrDocCandidate.data();
                                    if (ocrData.user_id !== userId) {
                                        throw new HttpsError('permission-denied', 'Ce jeton de preuve d\'achat ne vous appartient pas.');
                                    }
                                    if (ocrData.used === true) {
                                        throw new HttpsError('already-exists', 'Cette preuve d\'achat a déjà été utilisée.');
                                    }
                                    if (ocrData.expires_at && ocrData.expires_at.toMillis() < Date.now()) {
                                        throw new HttpsError('deadline-exceeded', 'La preuve d\'achat a expiré. Veuillez rescanner le ticket.');
                                    }
                                    ocrRefToConsume = ocrRefCandidate;
                                };

                                if (challengeId.startsWith('poi_')) {
                                    if (!userChallengeDoc.exists) {
                                        throw new HttpsError('permission-denied', 'Défi POI non commencé ou introuvable dans vos défis.');
                                    }
                                    const ucData = userChallengeDoc.data();
                                    const isNewDailyAttempt = isNewDailyChallengeAttempt(ucData);
                                    if (!isNewDailyAttempt && (ucData.reward_already_credited === true || ucData.completed === true)) {
                                        throw new HttpsError('already-exists', 'Ce défi a déjà été validé et récompensé.');
                                    }
                                    verifyChallengeReceiptIfRequired(ucData);
                                    transaction.set(userChallengeRef, {
                                        user_id: userId,
                                        challenge_id: challengeId,
                                        reward_already_credited: true,
                                        proof_verified: false,
                                        status: 'rewardClaimed',
                                        completed_at: admin.firestore.FieldValue.serverTimestamp()
                                    }, { merge: true });
                                } else {
                                    if (!userChallengeDoc.exists || !validStatuses.includes(userChallengeDoc.data().status)) {
                                        throw new HttpsError('permission-denied', 'Défi non commencé ou invalide dans vos défis.');
                                    }
                                    const ucData = userChallengeDoc.data();
                                    const isNewDailyAttempt = isNewDailyChallengeAttempt(ucData);
                                    if (!isNewDailyAttempt && (ucData.reward_already_credited === true || ucData.completed === true)) {
                                        throw new HttpsError('already-exists', 'Ce défi a déjà été validé et récompensé.');
                                    }
                                    verifyChallengeReceiptIfRequired(ucData);
                                    transaction.set(userChallengeRef, {
                                        user_id: userId,
                                        challenge_id: challengeId,
                                        reward_already_credited: true,
                                        proof_verified: false,
                                        status: 'rewardClaimed',
                                        completed_at: admin.firestore.FieldValue.serverTimestamp()
                                    }, { merge: true });
                                }

                                if (ocrRefToConsume) {
                                    transaction.update(ocrRefToConsume, {
                                        used: true,
                                        used_for_challenge_id: challengeId,
                                        claimed_at: admin.firestore.FieldValue.serverTimestamp()
                                    });
                                }
                            }

                            if (streakExpiredToReset) {
                                transaction.set(statsRef, {
                                    next_level_boost: 1.0,
                                    consecutive_logins: 0,
                                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                                }, { merge: true });
                                transaction.update(userRef, {
                                    next_level_boost: 1.0,
                                    consecutive_logins: 0
                                });
                            }

                            // Cooldown de 10 minutes SEULEMENT pour les validations de trajet ou de visite
                            const sourceLower = source.toLowerCase();
                            const isTripSource = !isVerifiedChallenge && (sourceLower.startsWith('trajet') || sourceLower.startsWith('visite'));
                            // Cooldown de 2 minutes pour tout trajet non-défi (empêche le contournement via source arbitraire)
                            const isTripSource = !isVerifiedChallenge;

                            if (isTripSource) {
                                const lastTripTime = statsData.last_trip_timestamp;
                                const now = admin.firestore.Timestamp.now();

                                if (lastTripTime) {
                                    const elapsedMs = now.toMillis() - lastTripTime.toMillis();
                                    if (elapsedMs < 2 * 60 * 1000) {
                                        const remainingSec = Math.ceil((2 * 60 * 1000 - elapsedMs) / 1000);
                                        throw new HttpsError('resource-exhausted', `Vous allez trop vite ! Veuillez attendre ${remainingSec}s avant de valider un autre trajet.`);
                                    }
                                }

                                // Vérification de la cohérence de durée par rapport au début réel du trajet (si disponible dans trip_logs)
                                if (tripLogData && tripLogData.started_at) {
                                    const startedMs = typeof tripLogData.started_at.toMillis === 'function'
                                        ? tripLogData.started_at.toMillis()
                                        : new Date(tripLogData.started_at).getTime();
                                    const tripElapsedSec = (now.toMillis() - startedMs) / 1000;
                                    if (tripElapsedSec > 0 && dbDurationSeconds > tripElapsedSec + 180) {
                                        console.warn(`⚠️ [ANTI-TRICHE SERVEUR] Durée déclarée (${dbDurationSeconds}s) supérieure au temps réel du trajet (${tripElapsedSec.toFixed(0)}s) pour ${userId}`);
                                        throw new HttpsError('permission-denied', `Durée de trajet incohérente avec le temps réel écoulé.`);
                                    }
                                }
                            }

                            const userData = userDoc.data() || {};
                            const currentLame = Number(userData.lame_points) || 0;
                            const currentTotalEarned = Number(userData.total_lame_earned) || 0;
                            const newLameBalance = roundLames(currentLame + amountToAdd);
                            const newTotalEarned = roundLames(currentTotalEarned + amountToAdd);

                            const updateData = {
                                lame_points: newLameBalance,
                                total_lame_earned: newTotalEarned,
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            };

                            const currentDist = Number(userData.total_distance_km) || 0.0;
                            const currentTrips = Number(userData.total_trips_count) || 0;
                            const currentCals = Number(userData.total_calories_burned) || 0;
                            const currentFriends = (userData.friend_ids || []).length;
                            const currentConsecutiveLogins = streakExpiredToReset
                                ? 0
                                : Number(statsData.consecutive_logins ?? userData.consecutive_logins ?? 0);

                            let newDist = currentDist;
                            let newTrips = currentTrips;
                            let newCals = currentCals;

                            // Mise à jour sécurisée des statistiques côté serveur pour tout trajet ou défi réel
                            if ((isTripSource || isVerifiedChallenge) && dbDistanceMeters > 0) {
                                const addedKm = parseFloat((dbDistanceMeters / 1000.0).toFixed(3));
                                let addedCals = 0;
                                if (travelMode === 'bicycling') {
                                    addedCals = Math.round(addedKm * 30);
                                } else if (travelMode === 'walking') {
                                    addedCals = Math.round(addedKm * 60);
                                } // 0 calorie pour transit / bus
                                newDist = parseFloat((currentDist + addedKm).toFixed(3));
                                newTrips = currentTrips + 1;
                                newCals = currentCals + addedCals;

                                updateData.total_distance_km = newDist;
                                updateData.total_trips_count = newTrips;
                                updateData.total_calories_burned = newCals;
                            }

                            // Promotion automatique statut VIP si Niveau 30+ et gestion expiration Pass VIP 7 jours
                            checkAndApplyVipStatus(newTotalEarned, updateData);

                            const effectiveLevel = updateData.current_level || userData.current_level || 1;
                            let isVipUser = (updateData.is_vip !== undefined) ? updateData.is_vip : (userData.is_vip || false);
                            if (isVipUser && effectiveLevel < 30 && userData.vip_expires_at) {
                                const vipExpMs = typeof userData.vip_expires_at.toMillis === 'function'
                                    ? userData.vip_expires_at.toMillis()
                                    : new Date(userData.vip_expires_at).getTime();
                                if (!isNaN(vipExpMs) && vipExpMs <= Date.now()) {
                                    isVipUser = false;
                                    updateData.is_vip = false;
                                }
                            }
                            const userLevel = effectiveLevel;

                            // 🏅 ÉVALUATION SÉCURISÉE DES 12 BADGES OFFICIELS (Anti-triche serveur)
                            const badgeEval = evaluateAllBadges({
                                totalDistanceKm: newDist,
                                totalTrips: newTrips,
                                totalCalories: newCals,
                                friendCount: currentFriends,
                                currentLevel: userLevel,
                                isVip: isVipUser,
                                consecutiveLogins: currentConsecutiveLogins,
                                existingBadges: userData.unlocked_badges || []
                            });
                            const allBadges = badgeEval.allBadges;
                            updateData.unlocked_badges = allBadges;
                            newlyUnlockedBadges = badgeEval.newlyUnlocked;

                            transaction.update(userRef, updateData);

                            // Synchronisation du profil public (le classement lit public_profiles)
                            const publicTripUpdate = {
                                lame_points: newLameBalance,
                                total_lame_earned: newTotalEarned,
                                current_level: updateData.current_level || userLevel,
                                is_vip: isVipUser,
                                total_distance_km: newDist,
                                total_trips_count: newTrips,
                                unlocked_badges: allBadges,
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            };
                            transaction.set(admin.firestore().collection('public_profiles').doc(userId), publicTripUpdate, { merge: true });

                            if (isTripSource) {
                                transaction.set(statsRef, {
                                    last_trip_timestamp: admin.firestore.FieldValue.serverTimestamp(),
                                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                                }, { merge: true });
                            }

                            // 🆕 MISE À JOUR DU TRIP_LOG POUR LE LIER AUX LAMES
                            if (tripId && !isVerifiedChallenge) {
                                const tripRef = userRef.collection('trip_logs').doc(tripId);
                                transaction.update(tripRef, {
                                    lames_earned: amountToAdd,
                                    validation_status: 'validated',
                                    validated_at: admin.firestore.FieldValue.serverTimestamp()
                                });
                            }

                            // 🆕 HISTORIQUE ENRICHI AVEC METADATA
                            const historyRef = userRef.collection('lame_history').doc();
                            const historyData = {
                                amount: amountToAdd,
                                source: source,
                                timestamp: admin.firestore.FieldValue.serverTimestamp(),
                                type: isVerifiedChallenge ? 'challenge' : 'trip',
                                metadata: {}
                            };

                            if (isVerifiedChallenge) {
                                historyData.metadata = { challenge_id: challengeId, challenge_reward: challengeReward };
                            } else {
                                const computedAvgSpeedKmh = dbDurationSeconds > 0 ? parseFloat(((dbDistanceMeters / 1000) / (dbDurationSeconds / 3600)).toFixed(2)) : 0;
                                historyData.metadata = {
                                    trip_id: tripId,
                                    travel_mode: travelMode,
                                    distance_meters: dbDistanceMeters,
                                    duration_seconds: dbDurationSeconds,
                                    avg_speed_kmh: computedAvgSpeedKmh,
                                    start_location: startLocation,
                                    end_location: endLocation,
                                    cheat_detected: cheatDetected,
                                    cheat_reason: cheatReason
                                };
                            }
                            transaction.set(historyRef, historyData);
                            newBalanceAfterTx = newLameBalance;
                            newTotalEarnedAfterTx = newTotalEarned;
                        });

                    console.log(`✅ [VALIDATION SERVEUR] ${amountToAdd} Lames créditées pour ${userId} (${source}), badges: ${newlyUnlockedBadges.join(',')}`);
                    return { success: true, amountAdded: amountToAdd, newlyUnlockedBadges: newlyUnlockedBadges };
                    return {
                        success: true,
                        amountAdded: amountToAdd,
                        newBalance: newBalanceAfterTx,
                        newTotalEarned: newTotalEarnedAfterTx,
                        newlyUnlockedBadges: newlyUnlockedBadges
                    };

                } catch (error) {
                    console.error("❌ Erreur validateTrip :", error);
                    if (error instanceof HttpsError) throw error;
                    throw new HttpsError('internal', error.message);
                }
            });

        // --- FONCTION DE SYNCHRONISATION / RÉPARATION SÉCURISÉE DES BADGES & STATS ---
        exports.syncUserBadgesAndStats = onCall(async (request) => {
            const context = request;
            verifyAppCheck(context);
            if (!context.auth) throw new HttpsError('unauthenticated', 'Non authentifié');

            const userId = context.auth.uid;
            const db = admin.firestore();
            const userRef = db.collection('users').doc(userId);

            const result = await db.runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                const statsDoc = await transaction.get(db.collection('user_stats').doc(userId));
                if (!userDoc.exists) throw new HttpsError('not-found', 'Utilisateur introuvable');

                const userData = userDoc.data() || {};
                const statsData = statsDoc.exists ? statsDoc.data() : {};
                const dist = Number(userData.total_distance_km) || 0.0;
                const trips = Number(userData.total_trips_count) || 0;
                const cals = Number(userData.total_calories_burned) || 0;
                const friends = (userData.friend_ids || []).length;
                const consecutiveLogins = Number(statsData.consecutive_logins ?? userData.consecutive_logins ?? 0);

                const levelUpdate = {};
                const computedLevel = checkAndApplyVipStatus(userData.total_lame_earned || 0, levelUpdate);
                let isVip = (levelUpdate.is_vip !== undefined) ? levelUpdate.is_vip : (userData.is_vip || false);
                if (isVip && computedLevel < 30 && userData.vip_expires_at) {
                    const vipExpMs = typeof userData.vip_expires_at.toMillis === 'function'
                        ? userData.vip_expires_at.toMillis()
                        : new Date(userData.vip_expires_at).getTime();
                    if (!isNaN(vipExpMs) && vipExpMs <= Date.now()) {
                        isVip = false;
                        levelUpdate.is_vip = false;
                    }
                }

                const { allBadges, newlyUnlocked } = evaluateAllBadges({
                    totalDistanceKm: dist,
                    totalTrips: trips,
                    totalCalories: cals,
                    friendCount: friends,
                    currentLevel: computedLevel,
                    isVip,
                    consecutiveLogins,
                    existingBadges: userData.unlocked_badges || []
                });

                transaction.update(userRef, {
                    ...levelUpdate,
                    unlocked_badges: allBadges,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });

                transaction.set(db.collection('public_profiles').doc(userId), {
                    current_level: computedLevel,
                    is_vip: isVip,
                    unlocked_badges: allBadges,
                    total_distance_km: dist,
                    total_trips_count: trips,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                return { newlyUnlocked, totalBadges: allBadges.length };
            });

            return result;
        });

        // --- FONCTION 5 : ACHAT DE RÉCOMPENSE / BOUTIQUE SERVEUR ---
        exports.purchaseShopItem = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🚀 [START] purchaseShopItem appelée");

            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Non authentifié');
            }
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const itemId = data.itemId;
            const itemTitle = data.itemTitle || 'Achat Boutique';

            const userRef = admin.firestore().collection('users').doc(userId);

            try {
                const result = await admin.firestore().runTransaction(async (transaction) => {
                    // 1. Le SERVEUR détermine et vérifie le prix réel de l'objet
                    let actualCost = 0;
                    if (!itemId) {
                        throw new HttpsError('invalid-argument', 'Identifiant de l\'objet (itemId) requis.');
                    }

                    const itemRef = admin.firestore().collection('shop_items').doc(itemId);
                    let actualTitle = 'Achat Boutique';
                    let itemType = 'Divers';

                    const itemDoc = await transaction.get(itemRef);
                    let itemData = null;
                    let targetCatalogRef = itemRef;
                    if (itemDoc.exists) {
                        const iData = itemDoc.data();
                        actualCost = Math.round(iData.cost_lame || iData.cost || 0);
                        actualTitle = iData.name || actualTitle;
                        itemType = iData.type || itemType;
                        itemData = itemDoc.data();
                        if (itemData.is_active === false) {
                            throw new HttpsError('failed-precondition', 'Cet article n\'est plus disponible.');
                        }
                        if (itemData.stock !== undefined && itemData.stock !== null && itemData.stock <= 0) {
                            throw new HttpsError('failed-precondition', 'Cet article est en rupture de stock.');
                        }
                        if (itemData.expiry_date) {
                            const expMs = typeof itemData.expiry_date.toMillis === 'function'
                                ? itemData.expiry_date.toMillis()
                                : new Date(itemData.expiry_date).getTime();
                            if (!isNaN(expMs) && expMs < Date.now()) {
                                throw new HttpsError('failed-precondition', 'Cet article a expiré.');
                            }
                        }
                        actualCost = Math.round(itemData.cost_lame || itemData.cost || 0);
                        actualTitle = itemData.name || actualTitle;
                        itemType = itemData.type || itemType;
                    } else {
                        const rewardRef = admin.firestore().collection('rewards').doc(itemId);
                        const rewardDoc = await transaction.get(rewardRef);
                        if (rewardDoc.exists) {
                            const rData = rewardDoc.data();
                            actualCost = Math.round(rData.cost_lame || rData.cost || 0);
                            if (rData.is_active === false) {
                                throw new HttpsError('failed-precondition', 'Cette récompense n\'est plus disponible.');
                            }
                            if (rData.stock !== undefined && rData.stock !== null && rData.stock <= 0) {
                                throw new HttpsError('failed-precondition', 'Cette récompense est épuisée (stock insuffisant).');
                            }
                            if (rData.expiry_date) {
                                const expMs = typeof rData.expiry_date.toMillis === 'function'
                                    ? rData.expiry_date.toMillis()
                                    : new Date(rData.expiry_date).getTime();
                                if (!isNaN(expMs) && expMs < Date.now()) {
                                    throw new HttpsError('failed-precondition', 'Cette récompense a expiré.');
                                }
                            }
                            const rOfferType = rData.offer_type || rData.type || '';
                            if (['auction', 'raffle', 'contest', 'campaignDonation', 'campaign_donation', 'campaign'].includes(rOfferType)) {
                                throw new HttpsError('failed-precondition', 'Ce type d\'offre ne peut pas être acheté directement en boutique.');
                            }
                            targetCatalogRef = rewardRef;
                            itemData = rData;
                            actualCost = Math.round(rData.eco_cost || rData.cost_lame || rData.cost || 0);
                            actualTitle = rData.title || actualTitle;
                            itemType = rData.type || itemType;
                            itemType = rData.offer_type || rData.type || itemType;
                            itemType = rOfferType || itemType;
                        } else {
                            throw new HttpsError('not-found', 'Objet de boutique introuvable dans le catalogue.');
                        }
                    }

                    if (data.cost && Math.round(data.cost) !== actualCost) {
                        console.warn(`⚠️ [ALERTE SÉCURITÉ] Coût client (${data.cost}) ≠ coût serveur (${actualCost}) pour ${itemId} par ${userId}`);
                    }

                    if (actualCost <= 0) {
                        throw new HttpsError('invalid-argument', 'Prix de l\'objet invalide.');
                    }

                    // 2. Le SERVEUR vérifie l'utilisateur
                    const userDoc = await transaction.get(userRef);
                    if (!userDoc.exists) {
                        throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                    }

                    const currentBalance = userDoc.data().lame_points || 0;
                    const userData = userDoc.data() || {};
                    const currentBalance = userData.lame_points || 0;
                    if (currentBalance < actualCost) {
                        throw new HttpsError('failed-precondition', 'Solde de Lames insuffisant.');
                    }

                    const newBalance = currentBalance - actualCost;
                    // Vérification anti-doublon pour les badges
                    if (itemType === 'Badge' || (itemId && itemId.startsWith('badge_'))) {
                        const badgeKey = itemData?.badge_id || itemId.replace('badge_', '') || 'eco_warrior';
                        const existingBadges = Array.isArray(userData.unlocked_badges) ? userData.unlocked_badges : [];
                        if (existingBadges.includes(badgeKey)) {
                            throw new HttpsError('already-exists', 'Vous possédez déjà ce badge.');
                        }
                    }

                    const newBalance = roundLames(currentBalance - actualCost);

                    // 3. Application de l'achat et de l'effet concret
                    const userUpdate = {
                        lame_points: newBalance,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    };
                    const publicProfileUpdate = {
                        lame_points: newBalance,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    };

                    // Application des effets selon le type
                    // Application des effets selon le type (en prolongeant les durées actives au lieu d'écraser)
                    if (itemType === 'Boost' || (itemId && itemId.startsWith('boost_'))) {
                        const explicitMult = Number(itemData?.multiplier);
                        const titleLower = actualTitle.toLowerCase();
                        const multiplier = (!isNaN(explicitMult) && explicitMult >= 1.1 && explicitMult <= 3.0)
                            ? explicitMult
                            : ((itemId.includes('2_0') || titleLower.includes('2.0') || titleLower.includes('x2')) ? 2.0 : 1.5);
                        userUpdate.active_boost_multiplier = multiplier;
                        userUpdate.active_boost_expires_at = admin.firestore.Timestamp.fromMillis(Date.now() + 24 * 3600 * 1000);
                        const existingBoostExpMs = userData.active_boost_expires_at?.toMillis
                            ? userData.active_boost_expires_at.toMillis()
                            : 0;
                        const boostBaseMs = Math.max(Date.now(), existingBoostExpMs);
                        userUpdate.active_boost_multiplier = Math.max(multiplier, existingBoostExpMs > Date.now() ? (Number(userData.active_boost_multiplier) || 1.0) : 1.0);
                        userUpdate.active_boost_expires_at = admin.firestore.Timestamp.fromMillis(boostBaseMs + 24 * 3600 * 1000);
                    } else if (itemType === 'Badge' || (itemId && itemId.startsWith('badge_'))) {
                        const badgeKey = itemData?.badge_id || itemId.replace('badge_', '') || 'eco_warrior';
                        userUpdate.unlocked_badges = admin.firestore.FieldValue.arrayUnion(badgeKey);
                        publicProfileUpdate.unlocked_badges = admin.firestore.FieldValue.arrayUnion(badgeKey);
                    } else if (itemType === 'VIP' || (itemId && itemId.startsWith('vip_'))) {
                        const existingVipExpMs = userData.vip_expires_at?.toMillis
                            ? userData.vip_expires_at.toMillis()
                            : 0;
                        const vipBaseMs = Math.max(Date.now(), existingVipExpMs);
                        userUpdate.is_vip = true;
                        userUpdate.vip_expires_at = admin.firestore.Timestamp.fromMillis(Date.now() + 7 * 24 * 3600 * 1000);
                        userUpdate.vip_expires_at = admin.firestore.Timestamp.fromMillis(vipBaseMs + 7 * 24 * 3600 * 1000);
                        publicProfileUpdate.is_vip = true;
                    }

                    if (itemData.stock !== undefined && itemData.stock !== null && itemData.stock > 0) {
                        transaction.update(targetCatalogRef, {
                            stock: admin.firestore.FieldValue.increment(-1),
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                    }

                    transaction.update(userRef, userUpdate);
                    const publicProfileRef = admin.firestore().collection('public_profiles').doc(userId);
                    transaction.set(publicProfileRef, publicProfileUpdate, { merge: true });

                    // Enregistrement de l'offre réclamée côté serveur (anti-triche)
                    const claimedRef = admin.firestore().collection('user_claimed_offers').doc();
                    transaction.set(claimedRef, {
                        user_id: userId,
                        user_email_contact: context.auth.token.email || 'inconnu',
                        reward_id: itemId,
                        details: { claimed_for_lame: actualCost, offer_title: actualTitle },
                        claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                        status: 'approved'
                    });

                    const historyRef = userRef.collection('lame_history').doc();
                    transaction.set(historyRef, {
                        amount: -actualCost,
                        source: `Achat: ${actualTitle}`,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });

                    return { newBalance, actualCost, actualTitle };
                });

                console.log(`✅ [ACHAT SERVEUR] -${result.actualCost} Lames pour ${userId} (${result.actualTitle}). Nouveau solde: ${result.newBalance}`);

                // Notification email transactionnelle client & administrateur
                try {
                    const userEmail = context.auth?.token?.email;
                    const safeTitle = esc(result.actualTitle);
                    if (userEmail) {
                        await admin.firestore().collection('mail').add({
                            to: userEmail,
                            message: {
                                subject: 'Confirmation de votre récompense WalkMoney',
                                html: `<p>Bonjour,</p><p>Votre commande pour <strong>${safeTitle}</strong> (-${result.actualCost} Lames) a bien été enregistrée et activée sur votre compte.</p><p>Merci pour votre engagement écologique !</p>`
                            },
                            created_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                    }

                    // 📧 Notification administrateur à support.parrel@gmail.com
                    await admin.firestore().collection('mail').add({
                        to: 'support.parrel@gmail.com',
                        message: {
                            subject: `🛍️ [WalkMoney Achat] Nouvelle commande : ${safeTitle}`,
                            html: `<h2>Nouvel achat boutique / récompense</h2>
                           <p><strong>Utilisateur (UID) :</strong> ${esc(userId)}</p>
                           <p><strong>Email :</strong> ${esc(userEmail || 'Non communiqué')}</p>
                           <p><strong>Article :</strong> ${safeTitle} (ID: ${esc(itemId)})</p>
                           <p><strong>Points Lames débités :</strong> ${result.actualCost}</p>
                           <p><strong>Nouveau solde utilisateur :</strong> ${result.newBalance}</p>
                           <p><strong>Date :</strong> ${new Date().toISOString()}</p>`
                        },
                        created_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                } catch (mailErr) {
                    console.warn("⚠️ Impossible d'enfiler l'email d'achat :", mailErr.message);
                }

                return { success: true, newBalance: result.newBalance, costDeducted: result.actualCost };

            } catch (error) {
                console.error("❌ Erreur purchaseShopItem :", error);
                if (error instanceof HttpsError) throw error;
                throw new HttpsError('internal', error.message);
            }
        });

        // --- FONCTION 6 : RÉCOMPENSE QUOTIDIENNE DE CONNEXION SERVEUR ---
        exports.claimDailyReward = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🚀 [START] claimDailyReward appelée");

            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const userRef = admin.firestore().collection('users').doc(userId);
            const statsRef = admin.firestore().collection('user_stats').doc(userId);
            let newlyUnlockedBadges = [];

            try {
                const result = await admin.firestore().runTransaction(async (transaction) => {
                    const userDoc = await transaction.get(userRef);
                    const statsDoc = await transaction.get(statsRef);
                    if (!userDoc.exists) {
                        throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                    }

                    const userData = userDoc.data();
                    const statsData = statsDoc.exists ? statsDoc.data() : {};
                    const lastLoginTimestamp = statsData.last_login_date || userData.last_login_date;

                    const now = new Date();
                    // Normalisation à minuit UTC pour comparaison de jours calendaires stricts
                    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

                    let consecutiveLogins = statsData.consecutive_logins || userData.consecutive_logins || 0;
                    let updated = false;

                    if (lastLoginTimestamp) {
                        const lastDate = lastLoginTimestamp.toDate();
                        const lastUtc = Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth(), lastDate.getUTCDate());
                        const diffDays = Math.floor((todayUtc - lastUtc) / (1000 * 60 * 60 * 24));

                        if (diffDays === 0) {
                            // Déjà connecté aujourd'hui
                            return {
                                updated: false,
                                consecutiveLogins: consecutiveLogins,
                                nextLevelBoost: statsData.next_level_boost || 1.0,
                                message: "Récompense déjà validée pour aujourd'hui."
                            };
                        } else if (diffDays === 1) {
                            // Connexion le lendemain : série continue
                            consecutiveLogins += 1;
                            updated = true;
                        } else {
                            // Plus d'un jour d'absence : série réinitialisée à 1
                            consecutiveLogins = 1;
                            updated = true;
                        }
                    } else {
                        // Première connexion
                        consecutiveLogins = 1;
                        updated = true;
                    }

                    // Calcul du multiplicateur de série (palier tous les 5 jours, max +50%)
                    const paliersActuels = Math.floor(consecutiveLogins / 5);
                    const bonusSerie = Math.min(paliersActuels * 0.1, 0.5);
                    const newNextLevelBoost = 1.0 + bonusSerie;

                    const currentLame = Number(userData.lame_points) || 0;
                    const currentTotalEarned = Number(userData.total_lame_earned) || 0;
                    const newBalance = roundLames(currentLame + 1);
                    const newTotalEarned = roundLames(currentTotalEarned + 1);

                    const userUpdate = {
                        lame_points: newBalance,
                        total_lame_earned: newTotalEarned,
                        consecutive_logins: consecutiveLogins,
                        next_level_boost: newNextLevelBoost,
                        last_login_date: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    };

                    const computedLevel = checkAndApplyVipStatus(newTotalEarned, userUpdate);
                    const effectiveVip = userUpdate.is_vip ?? (userData.is_vip || false);
                    const badgeEval = evaluateAllBadges({
                        totalDistanceKm: Number(userData.total_distance_km) || 0.0,
                        totalTrips: Number(userData.total_trips_count) || 0,
                        totalCalories: Number(userData.total_calories_burned) || 0,
                        friendCount: (userData.friend_ids || []).length,
                        currentLevel: computedLevel,
                        isVip: effectiveVip,
                        consecutiveLogins: consecutiveLogins,
                        existingBadges: userData.unlocked_badges || []
                    });
                    userUpdate.unlocked_badges = badgeEval.allBadges;
                    newlyUnlockedBadges = badgeEval.newlyUnlocked;

                    // Mise à jour users & user_stats synchronisée
                    transaction.update(userRef, userUpdate);
                    transaction.set(admin.firestore().collection('public_profiles').doc(userId), {
                        lame_points: newBalance,
                        total_lame_earned: newTotalEarned,
                        current_level: userUpdate.current_level,
                        is_vip: effectiveVip,
                        unlocked_badges: badgeEval.allBadges,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                    transaction.set(statsRef, {
                        consecutive_logins: consecutiveLogins,
                        last_login_date: admin.firestore.FieldValue.serverTimestamp(),
                        next_level_boost: newNextLevelBoost,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    const historyRef = userRef.collection('lame_history').doc();
                    transaction.set(historyRef, {
                        amount: 1,
                        source: 'Récompense quotidienne',
                        timestamp: admin.firestore.FieldValue.serverTimestamp(),
                        type: 'daily_reward',
                        metadata: {
                            consecutive_logins: consecutiveLogins,
                            streak_multiplier: newNextLevelBoost
                        }
                    });

                    return {
                        updated: true,
                        consecutiveLogins,
                        nextLevelBoost: newNextLevelBoost,
                        newBalance: newBalance,
                        newTotalEarned: newTotalEarned,
                        newlyUnlockedBadges: newlyUnlockedBadges
                    };
                });

                return { success: true, ...result };

            } catch (error) {
                if (error instanceof HttpsError) throw error;
                console.error("❌ Erreur claimDailyReward :", error);
                throw new HttpsError('internal', error.message);
            }
        });

        // --- FONCTION 7 : ACHAT DE TICKETS DE LOTERIE (RAFFLE) SERVEUR ---
        exports.purchaseRaffleTicket = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🚀 [START] purchaseRaffleTicket appelée");

            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const contestId = data.contestId;
            const ticketCount = Math.round(data.ticketCount || 0);

            if (!contestId || ticketCount <= 0 || ticketCount > 1000) {
                throw new HttpsError('invalid-argument', 'Nombre de tickets invalide (1 à 1000 max par achat).');
            }

            const userRef = admin.firestore().collection('users').doc(userId);
            const userStatsRef = admin.firestore().collection('user_stats').doc(userId);
            const rewardRef = admin.firestore().collection('rewards').doc(contestId);
            const contestStateRef = admin.firestore().collection('contest_state').doc(contestId);

            try {
                const result = await admin.firestore().runTransaction(async (transaction) => {
                    const userDoc = await transaction.get(userRef);
                    if (!userDoc.exists) {
                        throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                    }

                    let contestDoc = await transaction.get(rewardRef);
                    let contestData = contestDoc.exists ? contestDoc.data() : null;

                    if (!contestDoc.exists) {
                        const contestRef = admin.firestore().collection('contests').doc(contestId);
                        const legacyDoc = await transaction.get(contestRef);
                        if (legacyDoc.exists) {
                            contestDoc = legacyDoc;
                            contestData = legacyDoc.data();
                        } else {
                            throw new HttpsError('not-found', 'Concours ou loterie introuvable.');
                        }
                    }

                    const contestStateDoc = await transaction.get(contestStateRef);
                    const contestStateData = contestStateDoc.exists ? contestStateDoc.data() : {};

                    if (contestData.status && contestData.status !== 'open') {
                        throw new HttpsError('failed-precondition', 'Le concours n\'est pas ouvert.');
                    }

                    const rawEndDate = contestData.end_date || contestData.details_json?.end_date;
                    let endDate = null;
                    if (rawEndDate) {
                        endDate = typeof rawEndDate.toDate === 'function' ? rawEndDate.toDate() : new Date(rawEndDate);
                        if (isNaN(endDate.getTime())) endDate = null;
                    }
                    if (endDate && Date.now() > endDate.getTime()) {
                        throw new HttpsError('failed-precondition', 'Ce concours est terminé.');
                    }

                    const ticketCostLame = Math.round(
                        contestData?.details_json?.ticket_cost_eco ||
                        contestData?.eco_cost ||
                        contestData?.cost_lame ||
                        10
                    );

                    const totalCost = ticketCount * ticketCostLame;

                    const currentLame = userDoc.data().lame_points || 0;
                    if (currentLame < totalCost) {
                        throw new HttpsError('failed-precondition', `Fonds insuffisants (${currentLame} Lames disponibles, ${totalCost} requises).`);
                    }

                    const newBalance = currentLame - totalCost;

                    // Déduction des lames (uniquement du solde disponible lame_points)
                    transaction.update(userRef, {
                        lame_points: newBalance,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                    transaction.set(admin.firestore().collection('public_profiles').doc(userId), {
                        lame_points: newBalance,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Mise à jour de user_stats avec le total des Lames dépensées
                    transaction.set(userStatsRef, {
                        total_lames_spent: admin.firestore.FieldValue.increment(totalCost),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Incrémenter les tickets du concours dans contest_state ET dans rewards/contests
                    const currentTickets = contestStateData.total_tickets_sold ?? contestData?.details_json?.total_tickets_sold ?? contestData?.total_tickets_sold ?? 0;
                    const newTotalTickets = currentTickets + ticketCount;

                    transaction.set(contestStateRef, {
                        total_tickets_sold: newTotalTickets,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    if (contestDoc.ref) {
                        const currentDetails = contestData.details_json || {};
                        transaction.set(contestDoc.ref, {
                            total_tickets_sold: newTotalTickets,
                            details_json: {
                                ...currentDetails,
                                total_tickets_sold: newTotalTickets
                            },
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                    }

                    // Ajouter la participation
                    const entryRef = admin.firestore().collection('contest_entries').doc();
                    transaction.set(entryRef, {
                        contest_id: contestId,
                        user_id: userId,
                        entry_type: 'raffle_ticket',
                        submission_data: {
                            ticket_count: ticketCount,
                            cost_per_ticket_eco: ticketCostLame
                        },
                        created_at: admin.firestore.FieldValue.serverTimestamp()
                    });

                    // Historique Lames
                    const historyRef = userRef.collection('lame_history').doc();
                    transaction.set(historyRef, {
                        amount: -totalCost,
                        source: `Achat Loterie (${ticketCount} ticket${ticketCount > 1 ? 's' : ''})`,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });

                    return { newBalance, totalCost, ticketCount };
                });

                console.log(`✅ [RAFFLE SERVEUR] ${ticketCount} tickets achetés pour ${userId} (-${result.totalCost} Lames). Solde: ${result.newBalance}`);
                return { success: true, ...result };

            } catch (error) {
                console.error("❌ Erreur purchaseRaffleTicket :", error);
                if (error instanceof HttpsError) throw error;
                throw new HttpsError('internal', error.message);
            }
        });

        // --- FONCTION 8 : ENCHÈRES SÉCURISÉES SERVEUR ---
        exports.placeBid = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            console.log("🚀 [START] placeBid appelée");

            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const contestId = data.contestId;
            const rawBidAmount = Number(data.bidAmount);

            if (!contestId || isNaN(rawBidAmount) || rawBidAmount <= 0 || !Number.isInteger(rawBidAmount)) {
                throw new HttpsError('invalid-argument', 'Paramètres d\'enchère invalides (la mise doit être un nombre entier de Lames).');
            }
            const bidAmount = Math.round(rawBidAmount);

            const userRef = admin.firestore().collection('users').doc(userId);
            const userStatsRef = admin.firestore().collection('user_stats').doc(userId);
            const rewardRef = admin.firestore().collection('rewards').doc(contestId);
            const contestStateRef = admin.firestore().collection('contest_state').doc(contestId);

            try {
                const result = await admin.firestore().runTransaction(async (transaction) => {
                    const userDoc = await transaction.get(userRef);
                    if (!userDoc.exists) {
                        throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                    }

                    const userStatsDoc = await transaction.get(userStatsRef);
                    const userStatsData = userStatsDoc.exists ? userStatsDoc.data() : {};
                    const lastBidTime = userStatsData.last_bid_timestamp;
                    const now = admin.firestore.Timestamp.now();

                    // Anti-Spam / Anti-Contention : Cooldown de 3 secondes par utilisateur sur les enchères
                    if (lastBidTime) {
                        const elapsedMs = now.toMillis() - lastBidTime.toMillis();
                        if (elapsedMs < 3000) {
                            const remainingSec = ((3000 - elapsedMs) / 1000).toFixed(1);
                            throw new HttpsError('resource-exhausted', `Veuillez patienter ${remainingSec}s entre chaque enchère.`);
                        }
                    }

                    let contestDoc = await transaction.get(rewardRef);
                    if (!contestDoc.exists) {
                        const contestRef = admin.firestore().collection('contests').doc(contestId);
                        const legacyDoc = await transaction.get(contestRef);
                        if (legacyDoc.exists) {
                            contestDoc = legacyDoc;
                        } else {
                            throw new HttpsError('not-found', 'Enchère introuvable.');
                        }
                    }

                    const contestStateDoc = await transaction.get(contestStateRef);
                    const contestStateData = contestStateDoc.exists ? contestStateDoc.data() : {};
                    const contestData = contestDoc.data();

                    const currentHighestBid = Math.round(Number(
                        contestStateData.highest_bid ?? contestStateData.current_highest_bid ?? contestData.current_highest_bid ?? 0
                    ) || 0);
                    const rawMinBid = contestData.min_bid ?? contestData.details_json?.min_bid ?? 10;
                    const parsedMinBid = Math.ceil(Number(rawMinBid));
                    const minBid = (!isNaN(parsedMinBid) && parsedMinBid > 0) ? parsedMinBid : 10;

                    if (contestData.status && contestData.status !== 'open') {
                        throw new HttpsError('failed-precondition', 'L\'enchère n\'est pas ouverte.');
                    }

                    const rawEndDate = contestData.end_date || contestData.details_json?.end_date;
                    let endDate = null;
                    if (rawEndDate) {
                        endDate = typeof rawEndDate.toDate === 'function' ? rawEndDate.toDate() : new Date(rawEndDate);
                        if (isNaN(endDate.getTime())) endDate = null;
                    }
                    if (endDate && Date.now() > endDate.getTime()) {
                        throw new HttpsError('failed-precondition', 'Cette enchère est terminée.');
                    }

                    const minNextBid = currentHighestBid > 0 ? currentHighestBid + 1 : minBid;
                    if (bidAmount < minNextBid) {
                        throw new HttpsError('failed-precondition', `L'enchère doit être d'au moins ${minNextBid} Lames.`);
                    }

                    const oldBidderId = contestStateData.highest_bidder_user_id || contestData.highest_bidder_user_id;

                    let amountToDeduct = bidAmount;
                    if (oldBidderId && oldBidderId === userId) {
                        // L'utilisateur se surenchérit lui-même : on ne déduit que la différence
                        amountToDeduct = bidAmount - currentHighestBid;
                    }

                    const userLame = userDoc.data().lame_points || 0;
                    if (userLame < amountToDeduct) {
                        throw new HttpsError('failed-precondition', `Solde de Lames insuffisant (${userLame} disponibles, ${amountToDeduct} requises pour cette surenchère).`);
                    }

                    // Lire l'ancien enchérisseur si nécessaire (toutes les lectures doivent précéder les écritures dans une transaction)
                    let oldBidderDoc = null;
                    let oldBidderRef = null;
                    if (oldBidderId && oldBidderId !== userId) {
                        oldBidderRef = admin.firestore().collection('users').doc(oldBidderId);
                        oldBidderDoc = await transaction.get(oldBidderRef);
                    }

                    // Rembourser l'ancien enchérisseur uniquement s'il existe toujours
                    if (oldBidderId && oldBidderId !== userId && oldBidderRef) {
                        if (oldBidderDoc && oldBidderDoc.exists) {
                            transaction.update(oldBidderRef, {
                                lame_points: admin.firestore.FieldValue.increment(currentHighestBid),
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                            transaction.set(admin.firestore().collection('public_profiles').doc(oldBidderId), {
                                lame_points: (oldBidderDoc.data().lame_points || 0) + currentHighestBid,
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            }, { merge: true });

                            const refundHistoryRef = oldBidderRef.collection('lame_history').doc();
                            transaction.set(refundHistoryRef, {
                                amount: currentHighestBid,
                                source: `Remboursement Enchère (Surenchéri)`,
                                timestamp: admin.firestore.FieldValue.serverTimestamp()
                            });
                        } else {
                            console.warn(`⚠️ Ancien enchérisseur ${oldBidderId} introuvable (compte supprimé). Remboursement annulé.`);
                        }
                    }

                    // Débiter le nouvel enchérisseur (ou ajuster en cas d'auto-surenchère) avec FieldValue.increment
                    const newBalance = userLame - amountToDeduct;
                    transaction.update(userRef, {
                        lame_points: admin.firestore.FieldValue.increment(-amountToDeduct),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                    transaction.set(admin.firestore().collection('public_profiles').doc(userId), {
                        lame_points: newBalance,
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Mettre à jour le document de l'état de l'enchère (séparé pour éviter la contention)
                    transaction.set(contestStateRef, {
                        highest_bid: bidAmount,
                        current_highest_bid: bidAmount,
                        highest_bidder_user_id: userId,
                        total_bids: admin.firestore.FieldValue.increment(1),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Enregistrer l'horodatage de la dernière enchère de l'utilisateur pour le cooldown anti-spam
                    transaction.set(userStatsRef, {
                        last_bid_timestamp: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Ajouter l'entrée dans contest_entries
                    const entryRef = admin.firestore().collection('contest_entries').doc();
                    transaction.set(entryRef, {
                        contest_id: contestId,
                        user_id: userId,
                        entry_type: 'bid',
                        submission_data: { bid_amount: bidAmount },
                        created_at: admin.firestore.FieldValue.serverTimestamp()
                    });

                    // Historique Lames
                    const historyRef = userRef.collection('lame_history').doc();
                    transaction.set(historyRef, {
                        amount: -amountToDeduct,
                        source: `Enchère: ${contestData.product_name || contestData.title || contestId}`,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });

                    return { newBalance, bidAmount };
                });

                console.log(`✅ [ENCHÈRE SERVEUR] Enchère de ${bidAmount} Lames placée pour ${userId} sur ${contestId}. Nouveau solde: ${result.newBalance}`);
                return { success: true, ...result };

            } catch (error) {
                console.error("❌ Erreur placeBid :", error);
                if (error instanceof HttpsError) throw error;
                throw new HttpsError('internal', error.message);
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // --- FONCTION 8 : OPTIMISATION CLASSEMENT (SCHEDULED 1H -> 1 READ FIRESTORE) ---
        // ════════════════════════════════════════════════════════════════════════════
        exports.updateDailyLeaderboard = onSchedule('every 1 hours', async (event) => {
            console.log("🚀 [SCHEDULED] Agrégation du Top 100 dans leaderboards/daily_top");

            try {
                const snapshot = await admin.firestore()
                    .collection('public_profiles')
                    .orderBy('total_lame_earned', 'desc')
                    .limit(100)
                    .get();

                const entries = snapshot.docs.map((doc, index) => {
                    const data = doc.data();
                    return {
                        rank: index + 1,
                        id: doc.id,
                        username: data.username || 'WalkMoneyer',
                        total_lame_earned: roundLames(data.total_lame_earned || 0),
                        lame_points: roundLames(data.lame_points || 0),
                        current_level: data.current_level || 1,
                        country: data.country || 'Monde',
                        photo_url: data.photo_url || null,
                        is_vip: data.is_vip === true,
                        unlocked_badges: data.unlocked_badges || []
                    };
                });

                await admin.firestore().collection('leaderboards').doc('daily_top').set({
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    entries: entries,
                    count: entries.length
                });

                console.log(`✅ [LEADERBOARD] ${entries.length} utilisateurs agrégés dans leaderboards/daily_top (1 seule lecture Firestore pour les clients)`);
                return null;
            } catch (error) {
                console.error("❌ Erreur mise à jour classement:", error);
                return null;
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // --- FONCTION 9 : SUPPRESSION DU COMPTE & DONNÉES (RGPD ARTICLE 17 & APP STORE) ---
        // ════════════════════════════════════════════════════════════════════════════
        // Helper pour découper un tableau d'éléments en sous-tableaux de taille max (ex: 400 pour les batches Firestore)
        const chunkArray = (arr, size) => arr.reduce((acc, _, i) => {
            if (i % size === 0) acc.push(arr.slice(i, i + size));
            return acc;
        }, []);

        exports.deleteUserAccount = onCall({ timeoutSeconds: 300, memory: '512MiB', enforceAppCheck: false }, async (request) => {
            const data = request.data;
            const context = request;
            // Note RGPD (Art. 17) : ne jamais bloquer la suppression de compte sur App Check ou e-mail non vérifié.
            if (!context.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié');
            }
            // Note RGPD (Art. 17) : ne pas bloquer la suppression si l'e-mail n'est pas vérifié
            // (ex : faute de frappe à l'inscription). La sécurité repose sur le login récent (< 15 min).

            const userId = context.auth.uid;
            console.log(`⚠️ [RGPD] Suppression définitive du compte et des données pour ${userId}`);

            // Protection Item 143: Exiger un login récent (< 15 minutes)
            const authTime = context.auth.token?.auth_time;
            const currentTimeSec = Math.floor(Date.now() / 1000);
            if (authTime && (currentTimeSec - authTime) > 900) {
                throw new HttpsError('unauthenticated', 'Par mesure de sécurité, veuillez vous reconnecter avant de supprimer définitivement votre compte.');
            }

            let userEmail = context.auth.token?.email;
            if (!userEmail) {
                try {
                    const uRec = await admin.auth().getUser(userId);
                    userEmail = uRec.email;
                } catch (_) { }
            }

            try {
                const userRef = admin.firestore().collection('users').doc(userId);

                // Helper pour exécuter la suppression par lot de 400 documents max (limite 500 max par batch)
                const deleteQueryDocsChunked = async (querySnapshot) => {
                    if (querySnapshot.empty) return;
                    const chunks = chunkArray(querySnapshot.docs, 400);
                    for (const chunk of chunks) {
                        const batch = admin.firestore().batch();
                        chunk.forEach(doc => batch.delete(doc.ref));
                        await batch.commit();
                    }
                };

                // 1. Annulation des abonnements Stripe (Item 142)
                if (typeof stripe !== 'undefined' && stripe) {
                    try {
                        const userDocSnap = await userRef.get();
                        const customerId = userDocSnap.data()?.stripe_customer_id;
                        if (customerId) {
                            const subs = await stripe.subscriptions.list({ customer: customerId, status: 'active' });
                            for (const sub of subs.data) {
                                await stripe.subscriptions.cancel(sub.id);
                                console.log(`[RGPD] Abonnement Stripe ${sub.id} annulé pour ${userId}`);
                            }
                        }
                    } catch (stripeErr) {
                        console.warn(`⚠️ Erreur annulation abonnements Stripe pour ${userId}:`, stripeErr.message);
                    }
                }

                // 2. Supprimer l'historique des lames, trajets, cashback, notifications et offres gratuites (sous-collections)
                const historyDocs = await userRef.collection('lame_history').get();
                await deleteQueryDocsChunked(historyDocs);

                const tripDocs = await userRef.collection('trip_logs').get();
                await deleteQueryDocsChunked(tripDocs);

                const cbSubDocs = await userRef.collection('cashback_history').get();
                await deleteQueryDocsChunked(cbSubDocs);

                const notifSubDocs = await userRef.collection('notifications').get();
                await deleteQueryDocsChunked(notifSubDocs);

                const claimedFreeSubDocs = await userRef.collection('claimed_free_offers').get();
                await deleteQueryDocsChunked(claimedFreeSubDocs);

                // 3. Supprimer toutes les données liées dans les collections principales (Item 142)
                const collectionsToDelete = [
                    'user_claimed_offers',
                    'user_challenges',
                    'contest_entries',
                    'cashback_claims',
                    'ocr_validations',
                    'campaign_donations',
                    'user_activity_logs',
                    'challenge_proof_claims'
                ];
                for (const col of collectionsToDelete) {
                    const snapshot = await admin.firestore().collection(col).where('user_id', '==', userId).get();
                    await deleteQueryDocsChunked(snapshot);
                }

                // 4. Supprimer les e-mails de la collection mail (Item 142)
                if (userEmail) {
                    const mailToDocs = await admin.firestore().collection('mail').where('to', '==', userEmail).get();
                    await deleteQueryDocsChunked(mailToDocs);

                    const claimedContactDocs = await admin.firestore().collection('user_claimed_offers').where('user_email_contact', '==', userEmail).get();
                    await deleteQueryDocsChunked(claimedContactDocs);
                }
                const mailUserDocs = await admin.firestore().collection('mail').where('user_id', '==', userId).get();
                await deleteQueryDocsChunked(mailUserDocs);

                // 5. Supprimer la réservation de pseudo dans /usernames (Item 142)
                const usernameDocs = await admin.firestore().collection('usernames').where('uid', '==', userId).get();
                await deleteQueryDocsChunked(usernameDocs);

                // 6. Anonymiser les enchères (contest_state) et tickets de tombola (raffle_tickets) (Item 142)
                const contestStatesSnap = await admin.firestore().collection('contest_state').where('highest_bidder_user_id', '==', userId).get();
                if (!contestStatesSnap.empty) {
                    const chunks = chunkArray(contestStatesSnap.docs, 400);
                    for (const chunk of chunks) {
                        const b = admin.firestore().batch();
                        chunk.forEach(doc => b.update(doc.ref, {
                            highest_bidder_user_id: 'deleted_user',
                            highest_bidder_name: 'Utilisateur supprimé'
                        }));
                        await b.commit();
                    }
                }

                const rafflesSnap = await admin.firestore().collection('raffle_tickets').where('user_id', '==', userId).get();
                if (!rafflesSnap.empty) {
                    const chunks = chunkArray(rafflesSnap.docs, 400);
                    for (const chunk of chunks) {
                        const b = admin.firestore().batch();
                        chunk.forEach(doc => b.update(doc.ref, {
                            user_id: 'deleted_user',
                            username: 'Utilisateur supprimé'
                        }));
                        await b.commit();
                    }
                }

                // 7. Supprimer les fichiers Cloud Storage associés (preuves de défis, tickets, avatar) (Item 142)
                try {
                    const bucket = admin.storage().bucket();
                    await bucket.deleteFiles({ prefix: `challenge_proofs/${userId}/`, force: true });
                    await bucket.deleteFiles({ prefix: `receipts/${userId}/`, force: true });
                    await bucket.deleteFiles({ prefix: `user_avatars/${userId}`, force: true });
                } catch (storageErr) {
                    console.warn(`⚠️ Erreur suppression Storage pour ${userId}:`, storageErr.message);
                }

                // 8. Anonymiser les transactions magasins et les magasins créés par l'utilisateur
                const storeTxDocs = await admin.firestore().collectionGroup('store_transactions').where('user_id', '==', userId).get();
                if (!storeTxDocs.empty) {
                    const chunks = chunkArray(storeTxDocs.docs, 400);
                    for (const chunk of chunks) {
                        const txBatch = admin.firestore().batch();
                        chunk.forEach(doc => txBatch.update(doc.ref, {
                            user_id: 'deleted_user',
                            username: 'Utilisateur supprimé',
                            anonymized: true
                        }));
                        await txBatch.commit();
                    }
                }

                const storesSnapshot = await admin.firestore().collection('stores').where('owner_id', '==', userId).get();
                if (!storesSnapshot.empty) {
                    const chunks = chunkArray(storesSnapshot.docs, 400);
                    for (const chunk of chunks) {
                        const storeBatch = admin.firestore().batch();
                        chunk.forEach(doc => storeBatch.update(doc.ref, {
                            owner_id: 'deleted_user',
                            owner_anonymized: true,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }));
                        await storeBatch.commit();
                    }
                }

                // 8b. Retirer cet UID de friend_ids, friend_requests_sent et friend_requests_received des autres utilisateurs (RGPD)
                try {
                    const friendFields = ['friend_ids', 'friend_requests_sent', 'friend_requests_received'];
                    for (const field of friendFields) {
                        const snap = await admin.firestore().collection('users')
                            .where(field, 'array-contains', userId)
                            .get();
                        if (!snap.empty) {
                            const chunks = chunkArray(snap.docs, 400);
                            for (const chunk of chunks) {
                                const fBatch = admin.firestore().batch();
                                chunk.forEach(doc => fBatch.update(doc.ref, {
                                    [field]: admin.firestore.FieldValue.arrayRemove(userId)
                                }));
                                await fBatch.commit();
                            }
                        }
                    }
                } catch (friendCleanErr) {
                    console.warn(`⚠️ Erreur nettoyage amis/demandes pour ${userId}:`, friendCleanErr.message);
                }

                // 9. Supprimer le document profil utilisateur, user_stats et public_profiles (Item 142)
                await userRef.delete();
                await admin.firestore().collection('user_stats').doc(userId).delete();
                await admin.firestore().collection('public_profiles').doc(userId).delete();

                // 9b. Retirer immédiatement l'utilisateur du classement agrégé leaderboards/daily_top si présent
                try {
                    const lbRef = admin.firestore().collection('leaderboards').doc('daily_top');
                    await admin.firestore().runTransaction(async (tx) => {
                        const lbDoc = await tx.get(lbRef);
                        if (!lbDoc.exists) return;
                        const entries = Array.isArray(lbDoc.data()?.entries) ? lbDoc.data().entries : [];
                        const filtered = entries.filter(e => e && e.id !== userId).map((e, i) => ({ ...e, rank: i + 1 }));
                        if (filtered.length !== entries.length) {
                            tx.update(lbRef, { entries: filtered, count: filtered.length });
                        }
                    });
                } catch (lbErr) {
                    console.warn(`⚠️ Erreur retrait classement pour ${userId}:`, lbErr.message);
                }

                // 10. Supprimer le compte Firebase Auth (avec capture d'erreur si déjà supprimé)
                try {
                    await admin.auth().deleteUser(userId);
                } catch (authErr) {
                    console.warn(`⚠️ Compte Auth pour ${userId} introuvable ou déjà supprimé:`, authErr.message);
                }

                console.log(`✅ [RGPD] Compte et données de ${userId} définitivement supprimés.`);
                return { success: true };
            } catch (error) {
                console.error("❌ Erreur suppression de compte:", error);
                if (error instanceof HttpsError) throw error;
                throw new HttpsError('internal', error.message);
            }
        });

        // ===========================================================================
        // 🛡️ NOUVEAU : ANTI-TRICHE POUR LES PUBS, BOOSTS ET DONS
        // ===========================================================================

        // Helper : décroissance des Ad Points (1/2/3/4/5 pts toutes les 5h selon le palier)
        function computeDecayedAdPoints(points, lastDecayTimestamp) {
            let current = Number(points) || 0;
            if (current <= 0 || !lastDecayTimestamp) return Math.max(0, current);
            const lastMs = typeof lastDecayTimestamp.toMillis === 'function'
                ? lastDecayTimestamp.toMillis()
                : new Date(lastDecayTimestamp).getTime();
            if (isNaN(lastMs)) return current;
            const cycles = Math.floor((Date.now() - lastMs) / (5 * 3600 * 1000));
            for (let i = 0; i < cycles && current > 0; i++) {
                const loss = current < 10 ? 1 : current < 20 ? 2 : current < 30 ? 3 : current < 40 ? 4 : 5;
                current = Math.max(0, current - loss);
            }
            return current;
        }

        // --- 0. Synchronisation de la décroissance des Ad Points (écriture serveur uniquement) ---
        exports.syncAdPointDecay = onCall(async (request) => {
            await assertAppVersionValid(request);
            verifyAppCheck(request);
            if (!request.auth) throw new HttpsError('unauthenticated', 'Non autorisé');
            const statsRef = admin.firestore().collection('user_stats').doc(request.auth.uid);
            return admin.firestore().runTransaction(async (transaction) => {
                const statsDoc = await transaction.get(statsRef);
                const statsData = statsDoc.exists ? statsDoc.data() : {};
                const before = Number(statsData.ad_points ?? 0);
                const lastDecay = statsData.last_ad_point_decay_time;
                const after = computeDecayedAdPoints(before, lastDecay);
                if (after !== before && lastDecay) {
                    const lastMs = typeof lastDecay.toMillis === 'function'
                        ? lastDecay.toMillis()
                        : new Date(lastDecay).getTime();
                    const cycleMs = 5 * 3600 * 1000;
                    const cycles = !isNaN(lastMs) ? Math.floor((Date.now() - lastMs) / cycleMs) : 0;
                    const newDecayTs = (cycles > 0 && after > 0)
                        ? admin.firestore.Timestamp.fromMillis(lastMs + cycles * cycleMs)
                        : admin.firestore.FieldValue.serverTimestamp();
                    transaction.set(statsRef, {
                        ad_points: after,
                        last_ad_point_decay_time: newDecayTs
                    }, { merge: true });
                }
                return { adPoints: after };
            });
        });

        // --- 1. Regarder une pub générale (Ad Points) ---
        exports.addAdPoint = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            if (!context.auth) throw new HttpsError('unauthenticated', 'Non autorisé');
            await verifyEmailVerified(context);

            const userId = context.auth.uid;
            const userRef = admin.firestore().collection('users').doc(userId);
            const statsRef = admin.firestore().collection('user_stats').doc(userId);

            return admin.firestore().runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                const statsDoc = await transaction.get(statsRef);
                if (!userDoc.exists) throw new HttpsError('not-found', 'Profil introuvable.');

                const statsData = statsDoc.exists ? statsDoc.data() : {};
                const userData = userDoc.data();
                const lastAdTime = statsData.last_ad_point_timestamp;
                const now = admin.firestore.Timestamp.now();
                if (lastAdTime) {
                    const elapsedMs = now.toMillis() - lastAdTime.toMillis();
                    if (elapsedMs < 30000) {
                        const remainingSec = Math.ceil((30000 - elapsedMs) / 1000);
                        throw new HttpsError('resource-exhausted', `Veuillez patienter ${remainingSec}s avant de regarder une autre publicité.`);
                    }
                }

                // Anti-abus : Plafond journalier strict de 20 publicités récompensées
                const todayUtc = new Date().toISOString().slice(0, 10);
                const lastAdDay = statsData.last_ad_day || '';
                const dailyViews = (lastAdDay === todayUtc) ? (Number(statsData.daily_ad_views) || 0) : 0;
                const MAX_DAILY_ADS = 20;

                if (dailyViews >= MAX_DAILY_ADS) {
                    throw new HttpsError('resource-exhausted', `Limite quotidienne atteinte (${MAX_DAILY_ADS} publicités par jour). Revenez demain !`);
                }

                // Décroissance appliquée côté serveur avant l'ajout
                const currentPoints = computeDecayedAdPoints(statsData.ad_points ?? 0, statsData.last_ad_point_decay_time);

                if (currentPoints >= 50) {
                    throw new HttpsError('resource-exhausted', 'Max Ad Points atteints.');
                }

                const newPoints = currentPoints + 1;
                transaction.set(statsRef, {
                    ad_points: newPoints,
                    daily_ad_views: dailyViews + 1,
                    last_ad_day: todayUtc,
                    last_ad_point_timestamp: admin.firestore.FieldValue.serverTimestamp(),
                    last_ad_point_decay_time: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                return { newAdPoints: newPoints };
            });
        });

        // --- 2. Regarder une pub pour un magasin (Boost Cashback) ---
        exports.addStoreBoost = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            if (!context.auth) throw new HttpsError('unauthenticated', 'Non autorisé');
            await verifyEmailVerified(context);

            const storeId = data.storeId;
            if (!storeId) throw new HttpsError('invalid-argument', 'Store ID manquant');

            const userId = context.auth.uid;
            const userRef = admin.firestore().collection('users').doc(userId);
            const statsRef = admin.firestore().collection('user_stats').doc(userId);
            const storeRef = admin.firestore().collection('stores').doc(storeId);

            return admin.firestore().runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                const statsDoc = await transaction.get(statsRef);
                const storeDoc = await transaction.get(storeRef);

                if (!userDoc.exists) throw new HttpsError('not-found', 'Profil introuvable.');

                const userData = userDoc.data();
                const statsData = statsDoc.exists ? statsDoc.data() : {};

                const lastBoostTime = statsData.last_store_boost_timestamp;
                const now = admin.firestore.Timestamp.now();
                if (lastBoostTime) {
                    const elapsedMs = now.toMillis() - lastBoostTime.toMillis();
                    if (elapsedMs < 30000) {
                        const remainingSec = Math.ceil((30000 - elapsedMs) / 1000);
                        throw new HttpsError('resource-exhausted', `Veuillez patienter ${remainingSec}s entre deux boosts de magasin.`);
                    }
                }

                // 🚨 FIX 4 : Protection anti-bot : limite quotidienne de 10 boosts par jour et par magasin
                // Stockage dans un objet unique réinitialisé chaque jour pour éviter la croissance infinie du document
                const todayStr = new Date().toISOString().split('T')[0];
                const dailyBoostsObj = (statsData.daily_store_boosts && statsData.daily_store_boosts.date === todayStr)
                    ? statsData.daily_store_boosts
                    : { date: todayStr, counts: {} };
                const dailyCounts = { ...(dailyBoostsObj.counts || {}) };
                const dailyBoosts = Number(dailyCounts[storeId] || 0);

                if (dailyBoosts >= 10) {
                    throw new HttpsError('resource-exhausted', 'Limite quotidienne de boosts atteinte pour ce magasin (10 max par jour).');
                }
                dailyCounts[storeId] = dailyBoosts + 1;

                const isVip = userData.is_vip === true;
                const storeHasBoost = storeDoc.exists && storeDoc.data().is_premium_ad_boost_enabled === true;
                const cashbackRate = storeDoc.exists ? (storeDoc.data().cashback_rate || 0.05) : 0.05;

                const effectivelySuperPremium = isVip && storeHasBoost;
                const effectivelyPremium = isVip || storeHasBoost;

                const storeBoosts = statsData.store_boosts || {};
                const boostEntry = storeBoosts[storeId];
                let currentBoost = boostEntry?.amount || 0.0;
                if (currentBoost > 0 && boostEntry?.last_update) {
                    currentBoost = calculateDecayedBoost(currentBoost, boostEntry.last_update, isVip);
                }

                let gain = 0.01;
                if (currentBoost >= 1.0) {
                    gain = effectivelySuperPremium ? 0.8 : (effectivelyPremium ? 0.4 : 0.2);
                } else {
                    gain = effectivelySuperPremium ? 0.04 : (effectivelyPremium ? 0.02 : 0.01);
                }

                let maxCap = Math.max(cashbackRate * 100.0, 1.0);
                let newAmount = Math.min(currentBoost + gain, maxCap);

                // Nettoyage et mise à jour de la map des boosts imbriquée
                const currentStoreBoosts = statsData.store_boosts || {};
                const updatedStoreBoosts = { ...currentStoreBoosts };
                if (newAmount <= 0) {
                    delete updatedStoreBoosts[storeId];
                } else {
                    updatedStoreBoosts[storeId] = {
                        amount: newAmount,
                        last_update: admin.firestore.FieldValue.serverTimestamp()
                    };
                }

                transaction.set(statsRef, {
                    last_store_boost_timestamp: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    daily_store_boosts: {
                        date: todayStr,
                        counts: dailyCounts
                    },
                    store_boosts: updatedStoreBoosts
                }, { merge: true });

                return {
                    newAmount: newAmount,
                    gain: gain,
                    maxReached: newAmount === maxCap,
                    effectivelySuperPremium: effectivelySuperPremium
                };
            });
        });

        // --- 3. Dépenser des lames (Dons, Arbres, Virements) ---
        exports.processDonation = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            if (!context.auth) throw new HttpsError('unauthenticated', 'Non autorisé');
            await verifyEmailVerified(context);

            // NOUVEAU : Récupération du flag d'anonymat
            const { amount, offerId, offerTitle, email, isInstantApproval, isAnonymous } = data;
            const userId = context.auth.uid;
            const userRef = admin.firestore().collection('users').doc(userId);
            const claimedRef = admin.firestore().collection('user_claimed_offers').doc();

            let mailPayload = null;
            const donationResult = await admin.firestore().runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                if (!userDoc.exists) {
                    throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                }

                let cost = 0;
                let isCampaign = false;
                let serverOfferTitle = 'Offre / Don';
                let serverIsInstantApproval = false;

                const isSpecialDonation = offerId === 'plant_tree_action' || (typeof offerId === 'string' && offerId.startsWith('sdg_donation_'));

                if (offerId && !isSpecialDonation) {
                    const rewardRef = admin.firestore().collection('rewards').doc(offerId);
                    const rewardDoc = await transaction.get(rewardRef);
                    if (!rewardDoc.exists) {
                        throw new HttpsError('not-found', 'Offre introuvable dans le catalogue.');
                    }
                    const rData = rewardDoc.data();
                    serverOfferTitle = rData.title || offerTitle || 'Offre / Don';

                    if (rData.is_active === false) {
                        throw new HttpsError('failed-precondition', 'Cette offre n\'est plus disponible.');
                    }
                    if (rData.expiry_date) {
                        const expMillis = typeof rData.expiry_date.toMillis === 'function'
                            ? rData.expiry_date.toMillis()
                            : new Date(rData.expiry_date).getTime();
                        if (!isNaN(expMillis) && expMillis < Date.now()) {
                            throw new HttpsError('failed-precondition', 'Cette offre a expiré.');
                        }
                    }
                    if (rData.stock !== undefined && rData.stock !== null && rData.stock <= 0) {
                        throw new HttpsError('failed-precondition', 'Cette offre est épuisée (stock insuffisant).');
                    }

                    const fetchedCost = rData.eco_cost ?? rData.cost_lame ?? rData.cost;
                    const rType = rData.offer_type || rData.type || '';
                    const isDonationCampaign =
                        rData.offer_type === 'campaign_donation' ||
                        rData.offer_type === 'campaignDonation' ||
                        rData.offer_type === 'campaign' ||
                        rData.type === 'campaign_donation' ||
                        rData.type === 'campaignDonation' ||
                        rData.type === 'campaign' ||
                        rType === 'campaign_donation' ||
                        rType === 'campaignDonation' ||
                        rType === 'campaign' ||
                        (rData.details_json && typeof rData.details_json === 'object' &&
                            (rData.details_json.goal_amount_eco !== undefined || rData.details_json.target_amount_eco !== undefined));

                    // Approbation instantanée décidée UNIQUEMENT par le serveur (jamais par le client)
                    serverIsInstantApproval = isDonationCampaign || rType === 'promoCode' || rType === 'freeOffer';

                    if (isDonationCampaign) {
                        const userAmount = parseFloat(amount);
                        const minCost = (fetchedCost !== undefined && !isNaN(parseFloat(fetchedCost)) && parseFloat(fetchedCost) > 0)
                            ? parseFloat(fetchedCost)
                        const userAmount = Math.round(Number(amount));
                        const minCost = (fetchedCost !== undefined && !isNaN(Number(fetchedCost)) && Number(fetchedCost) > 0)
                            ? Math.round(Number(fetchedCost))
                            : 10;
                        if (isNaN(userAmount) || userAmount < minCost) {
                            throw new HttpsError('invalid-argument', `Le montant minimum pour cette campagne est de ${minCost} Lames.`);
                        if (!Number.isFinite(userAmount) || userAmount < minCost || userAmount > 100000) {
                            throw new HttpsError('invalid-argument', `Le montant minimum pour cette campagne est de ${minCost} Lames (entier requis).`);
                        }
                        cost = userAmount;
                    } else if (fetchedCost !== undefined && fetchedCost !== null && !isNaN(parseFloat(fetchedCost))) {
                        cost = parseFloat(fetchedCost);
                    } else if (fetchedCost !== undefined && fetchedCost !== null && !isNaN(Number(fetchedCost))) {
                        cost = Math.round(Number(fetchedCost));
                        if (cost < 0) {
                            throw new HttpsError('invalid-argument', 'Coût de l\'offre invalide.');
                        }
                    } else {
                        throw new HttpsError('invalid-argument', 'Coût de l\'offre invalide.');
                    }

                    // Protection anti-spam / anti-réclamation infinie pour les offres gratuites (eco_cost == 0)
                    let freeClaimRef = null;
                    if (cost === 0 && !isDonationCampaign) {
                        freeClaimRef = userRef.collection('claimed_free_offers').doc(offerId);
                        const freeClaimDoc = await transaction.get(freeClaimRef);
                        if (freeClaimDoc.exists) {
                            throw new HttpsError('already-exists', 'Vous avez déjà réclamé cette offre gratuite.');
                        }
                    }

                    // Décrémenter le stock si applicable
                    if (rData.stock !== undefined && rData.stock !== null && rData.stock > 0) {
                        transaction.update(rewardRef, {
                            stock: admin.firestore.FieldValue.increment(-1),
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                    }

                    if (freeClaimRef) {
                        transaction.set(freeClaimRef, {
                            offer_id: offerId,
                            claimed_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                    }

                    // Si c'est réellement une campagne solidaire, on met à jour les détails de la campagne
                    if (isDonationCampaign) {
                        isCampaign = true;
                        const currentDetails = Object.assign({}, rData.details_json || {});
                        const currentAmt = Number(currentDetails.current_amount_eco || 0);
                        const currentDonors = Number(currentDetails.current_donors || 0);

                        currentDetails.current_amount_eco = currentAmt + cost;
                        currentDetails.current_donors = currentDonors + 1;

                        transaction.update(rewardRef, {
                            details_json: currentDetails,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        });

                        // Enregistrer le don dans la collection campaign_donations pour le classement
                        const donationRef = admin.firestore().collection('campaign_donations').doc();
                        const userData = userDoc.data();
                        transaction.set(donationRef, {
                            campaign_id: offerId,
                            offer_id: offerId,
                            user_id: isAnonymous ? 'anonymous' : userId,
                            username: isAnonymous ? 'Anonyme' : (userData.username || 'Utilisateur'),
                            amount_eco: cost,
                            amount: cost,
                            created_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    }
                } else {
                    const rawCost = parseFloat(amount);
                    if (isNaN(rawCost) || rawCost <= 0) {
                        throw new HttpsError('invalid-argument', 'Montant de don invalide.');
                    const rawCost = Math.round(Number(amount));
                    if (!Number.isFinite(rawCost) || rawCost <= 0) {
                        throw new HttpsError('invalid-argument', 'Montant de don invalide (nombre entier positif requis).');
                    }
                    if (offerId === 'plant_tree_action' && rawCost < 1000) {
                        throw new HttpsError('invalid-argument', 'Planter un arbre nécessite au moins 1000 Lames.');
                    if (offerId === 'plant_tree_action') {
                        if (rawCost < 1000 || rawCost > 100000) {
                            throw new HttpsError('invalid-argument', 'Planter un arbre nécessite entre 1000 et 100000 Lames.');
                        }
                        serverOfferTitle = 'Plantation d\'arbre';
                        serverIsInstantApproval = true;
                    } else if (typeof offerId === 'string' && offerId.startsWith('sdg_donation_')) {
                        if (rawCost < 100 || rawCost > 5000) {
                            throw new HttpsError('invalid-argument', 'Montant de don ODD invalide (minimum 100, maximum 5000 Lames).');
                        }
                        serverOfferTitle = (typeof offerTitle === 'string' && offerTitle.trim()) ? offerTitle.trim().substring(0, 80) : 'Don ODD';
                        serverIsInstantApproval = true;
                    } else {
                        if (rawCost < 100 || rawCost > 5000) {
                            throw new HttpsError('invalid-argument', 'Montant de don libre invalide (minimum 100, maximum 5000 Lames).');
                        }
                        serverOfferTitle = 'Don libre';
                        serverIsInstantApproval = true;
                    }
                    if (!offerId && (rawCost < 100 || rawCost > 5000)) {
                        throw new HttpsError('invalid-argument', 'Montant de don libre invalide (minimum 100, maximum 5000 Lames).');
                    }
                    cost = rawCost;

                    // Enregistrer les dons ODD (sdg_donation_*) dans campaign_donations pour le compteur ODD
                    if (typeof offerId === 'string' && offerId.startsWith('sdg_donation_')) {
                        const donationRef = admin.firestore().collection('campaign_donations').doc();
                        const userData = userDoc.data();
                        transaction.set(donationRef, {
                            campaign_id: offerId,
                            offer_id: offerId,
                            user_id: isAnonymous ? 'anonymous' : userId,
                            username: isAnonymous ? 'Anonyme' : (userData.username || 'Utilisateur'),
                            amount_eco: cost,
                            amount: cost,
                            created_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    }
                }

                const currentLame = userDoc.data().lame_points || 0;
                if (currentLame < cost) {
                    throw new HttpsError('failed-precondition', 'Fonds insuffisants.');
                }

                transaction.update(userRef, {
                    lame_points: admin.firestore.FieldValue.increment(-cost),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
                transaction.set(admin.firestore().collection('public_profiles').doc(userId), {
                    lame_points: currentLame - cost,
                    lame_points: roundLames(currentLame - cost),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                const safeOfferTitle = offerTitle || 'Offre / Don';
                const safeOfferTitle = serverOfferTitle;
                const contactEmail = (email && String(email).trim()) || context.auth.token.email || 'inconnu';

                transaction.set(claimedRef, {
                    user_id: userId,
                    user_email_contact: contactEmail,
                    reward_id: offerId || 'donation',
                    is_anonymous: isAnonymous || false,
                    details: { claimed_for_lame: cost, offer_title: safeOfferTitle },
                    claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                    status: isInstantApproval ? 'approved' : 'pending',
                    status: serverIsInstantApproval ? 'approved' : 'pending',
                });

                const historyRef = userRef.collection('lame_history').doc();
                transaction.set(historyRef, {
                    amount: -cost,
                    source: `Dépense : ${safeOfferTitle}`,
                    timestamp: admin.firestore.FieldValue.serverTimestamp()
                });

                mailPayload = {
                    userEmail: contactEmail !== 'inconnu' ? contactEmail : null,
                    accountEmail: context.auth?.token?.email || null,
                    safeHtmlTitle: esc(safeOfferTitle),
                    cost,
                    newBalance: currentLame - cost,
                    newBalance: roundLames(currentLame - cost),
                    isInstantApproval: serverIsInstantApproval,
                };

                return { success: true, newBalance: currentLame - cost };
                return { success: true, newBalance: roundLames(currentLame - cost) };
            });

            // Notification email transactionnelle exécutée APRÈS commit de la transaction
            if (mailPayload) {
                try {
                    const { userEmail, accountEmail, safeHtmlTitle, cost, newBalance } = mailPayload;
                    const { userEmail, accountEmail, safeHtmlTitle, cost, newBalance, isInstantApproval: serverApproved } = mailPayload;
                    if (userEmail) {
                        await admin.firestore().collection('mail').add({
                            to: userEmail,
                            message: {
                                subject: 'Merci pour votre demande / don WalkMoney ! 🌱',
                                html: `<p>Bonjour,</p><p>Nous confirmons la prise en compte de votre contribution de <strong>${cost} Lames</strong> pour : <strong>${safeHtmlTitle}</strong>.</p><p>Merci d'agir pour un avenir durable !</p>`
                            },
                            created_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                    }

                    // 📧 Notification administrateur à support.parrel@gmail.com
                    await admin.firestore().collection('mail').add({
                        to: 'support.parrel@gmail.com',
                        message: {
                            subject: `🎁 [WalkMoney Demande] Nouvelle offre / don : ${safeHtmlTitle}`,
                            html: `<h2>Nouvelle demande de récompense / don</h2>
                           <p><strong>Utilisateur (UID) :</strong> ${esc(userId)}</p>
                           <p><strong>Email saisi / PayPal :</strong> ${esc(userEmail || 'Non communiqué')}</p>
                           <p><strong>Email compte :</strong> ${esc(accountEmail || 'Non communiqué')}</p>
                           <p><strong>Offre :</strong> ${safeHtmlTitle} (ID: ${esc(offerId || 'donation')})</p>
                           <p><strong>Points Lames dépensés :</strong> ${cost}</p>
                           <p><strong>Statut :</strong> ${isInstantApproval ? 'Validé automatiquement' : 'En attente de validation manuelle'}</p>
                           <p><strong>Statut :</strong> ${serverApproved ? 'Validé automatiquement' : 'En attente de validation manuelle'}</p>
                           <p><strong>Nouveau solde :</strong> ${newBalance}</p>
                           <p><strong>Date :</strong> ${new Date().toISOString()}</p>`
                        },
                        created_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                } catch (mailErr) {
                    console.warn("⚠️ Impossible d'enfiler l'email de don :", mailErr.message);
                }
            }

            return donationResult;
        });

        // Helper : Calcul de la décroissance temporelle (Decay) des boosts de magasin
        function calculateDecayedBoost(initialAmount, lastUpdateTimestamp, isVip) {
            if (!initialAmount || initialAmount <= 0 || !lastUpdateTimestamp) return 0.0;

            let lastUpdateMs = 0;
            if (typeof lastUpdateTimestamp.toMillis === 'function') {
                lastUpdateMs = lastUpdateTimestamp.toMillis();
            } else if (lastUpdateTimestamp._seconds) {
                lastUpdateMs = lastUpdateTimestamp._seconds * 1000;
            } else if (lastUpdateTimestamp.toDate) {
                lastUpdateMs = lastUpdateTimestamp.toDate().getTime();
            } else {
                lastUpdateMs = new Date(lastUpdateTimestamp).getTime();
            }

            const elapsedSeconds = Math.floor((Date.now() - lastUpdateMs) / 1000);
            if (isNaN(elapsedSeconds) || elapsedSeconds <= 0) return Number(initialAmount);

            let simulatedAmount = Number(initialAmount);
            let secondsSimulated = 0;

            while (simulatedAmount > 0) {
                let stepMinutes, lossAmount;
                if (simulatedAmount >= 1.0) {
                    stepMinutes = isVip ? 10 : 5;
                    lossAmount = isVip ? 0.05 : 0.10;
                } else if (simulatedAmount >= 0.60) {
                    stepMinutes = 5;
                    lossAmount = 0.06;
                } else if (simulatedAmount >= 0.50) {
                    stepMinutes = 10;
                    lossAmount = 0.05;
                } else if (simulatedAmount >= 0.40) {
                    stepMinutes = 15;
                    lossAmount = 0.04;
                } else if (simulatedAmount >= 0.30) {
                    stepMinutes = 20;
                    lossAmount = 0.03;
                } else if (simulatedAmount >= 0.20) {
                    stepMinutes = 25;
                    lossAmount = 0.02;
                } else if (simulatedAmount >= 0.10) {
                    stepMinutes = 30;
                    lossAmount = 0.01;
                } else {
                    stepMinutes = 60;
                    lossAmount = 0.01;
                }

                const stepSeconds = stepMinutes * 60;
                if (secondsSimulated + stepSeconds <= elapsedSeconds) {
                    simulatedAmount -= lossAmount;
                    secondsSimulated += stepSeconds;
                } else {
                    break;
                }
            }

            return Math.max(0.0, Math.round(simulatedAmount * 1000) / 1000);
        }

        // --- 4. Valider un Ticket de Caisse et Calculer le Cashback ---
        exports.claimCashback = onCall(async (request) => {
            await assertAppVersionValid(request);
            const data = request.data;
            const context = request;
            verifyAppCheck(context);
            if (!context.auth) throw new HttpsError('unauthenticated', 'Non autorisé');
            await verifyEmailVerified(context);

            const { storeId, receiptToken, rawText } = data;
            const { storeId, receiptToken } = data;
            const userId = context.auth.uid;

            if (!storeId) {
                throw new HttpsError('invalid-argument', 'Store ID manquant.');
            }

            // 🚨 FIX 2 : Exiger le jeton de validation OCR éphémère émis par Document AI / Gemini
            if (!receiptToken) {
                throw new HttpsError('invalid-argument', 'Jeton de validation OCR manquant. Veuillez d\'abord scanner votre reçu.');
            }

            const userRef = admin.firestore().collection('users').doc(userId);
            const statsRef = admin.firestore().collection('user_stats').doc(userId);
            const storeRef = admin.firestore().collection('stores').doc(storeId);
            const ocrRef = admin.firestore().collection('ocr_validations').doc(receiptToken);

            const transactionResult = await admin.firestore().runTransaction(async (transaction) => {
                // 🚨 FIX 2 : Vérification atomique du jeton OCR
                const ocrDoc = await transaction.get(ocrRef);
                if (!ocrDoc.exists) {
                    throw new HttpsError('not-found', 'Jeton de validation du reçu introuvable ou expiré.');
                }
                const ocrData = ocrDoc.data();

                if (ocrData.user_id !== userId) {
                    throw new HttpsError('permission-denied', 'Ce jeton de validation ne correspond pas à votre compte.');
                }

                if (ocrData.used === true) {
                    throw new HttpsError('already-exists', 'Ce reçu a déjà été réclamé.');
                }

                if (ocrData.expires_at && ocrData.expires_at.toMillis() < Date.now()) {
                    throw new HttpsError('deadline-exceeded', 'Le jeton de validation du reçu a expiré (limite de 5 minutes).');
                }

                const validText = (ocrData.extracted_text || '').trim();

                // 🚨 FIX 8 : Seule l'IA Vision (processReceiptOCR) fait foi pour le montant certifié
                // Aucun fallback regex ni texte fourni par le client n'est accepté.
                const rawAmount = Number(ocrData.extracted_amount);

                if (!rawAmount || isNaN(rawAmount) || rawAmount <= 0) {
                    throw new HttpsError('invalid-argument', 'Montant total invalide ou introuvable sur le ticket certifié par l\'IA.');
                }

                        if (!rawAmount || isNaN(rawAmount) || rawAmount <= 0) {
                            throw new HttpsError('invalid-argument', 'Montant total invalide ou introuvable sur le ticket certifié.');
                        }
                const isCapped = rawAmount > 100.0;
                const amount = Math.min(rawAmount, 100.0); // Plafond anti-triche 100€

                        const isCapped = rawAmount > 100.0;
                        const amount = Math.min(rawAmount, 100.0); // Plafond anti-triche 100€
                // Empreinte anti-rejeu déterministe et multi-clés (numéro de ticket + date/heure + imageHash + anti-croisement défis)
                const parsedReceiptDate = parseReceiptDate(ocrData.extracted_date);
                const cleanDate = parsedReceiptDate
                    ? parsedReceiptDate.iso
                    : (ocrData.extracted_date || '').toString().replace(/[^0-9]/g, '');
                const cleanTime = (ocrData.extracted_time || '').toString().replace(/[^0-9]/g, '');
                const receiptNumber = (ocrData.extracted_receipt_number || ocrData.receipt_number || '')
                    .toString()
                    .replace(/[^a-zA-Z0-9]/g, '')
                    .toLowerCase();
                const imageHash = (ocrData.image_hash || '').toString().trim();
                const uniqueReceiptKey = receiptNumber
                    ? `num_${receiptNumber}`
                    : (cleanDate && cleanTime
                        ? `dt_${cleanDate}_${cleanTime}`
                        : (cleanDate
                            ? `d_${cleanDate}`
                            : (imageHash ? `img_${imageHash}` : `u_${userId}_nodate`)));
                const receiptHash = crypto.createHash('sha256')
                    .update(`${storeId}_${amount.toFixed(2)}_${uniqueReceiptKey}`)
                    .digest('hex');
                // Clé secondaire date+heure si un numéro de ticket existe (empêche le rejeu en masquant le numéro sur une 2e photo)
                const secondaryDtHash = (receiptNumber && cleanDate && cleanTime)
                    ? crypto.createHash('sha256')
                        .update(`${storeId}_${amount.toFixed(2)}_dt_${cleanDate}_${cleanTime}`)
                        .digest('hex')
                    : null;

                        // Empreinte anti-rejeu déterministe et robuste (ne JAMAIS utiliser receiptToken aléatoire)
                        const parsedReceiptDate = parseReceiptDate(ocrData.extracted_date);
                        const cleanDate = parsedReceiptDate
                            ? parsedReceiptDate.iso
                            : (ocrData.extracted_date || '').toString().replace(/[^0-9]/g, '');
                        const cleanTime = (ocrData.extracted_time || '').toString().replace(/[^0-9]/g, '');
                        const receiptNumber = (ocrData.extracted_receipt_number || ocrData.receipt_number || '')
                            .toString()
                            .replace(/[^a-zA-Z0-9]/g, '')
                            .toLowerCase();
                        const imageHash = (ocrData.image_hash || '').toString().trim();
                        const uniqueReceiptKey = receiptNumber
                            ? `num_${receiptNumber}`
                            : (cleanDate && cleanTime
                                ? `dt_${cleanDate}_${cleanTime}`
                                : (cleanDate
                                    ? `d_${cleanDate}`
                                    : (imageHash ? `img_${imageHash}` : `u_${userId}_nodate`)));
                        const receiptHash = crypto.createHash('sha256')
                            .update(`${storeId}_${amount.toFixed(2)}_${uniqueReceiptKey}`)
                            .digest('hex');
                // TOUTES LES LECTURES DE LA TRANSACTION SONT EFFECTUÉES EN PREMIER
                const claimRef = admin.firestore().collection('cashback_claims').doc(receiptHash);
                const claimDoc = await transaction.get(claimRef);
                if (claimDoc.exists) {
                    throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été scanné et validé.');
                }

                        // TOUTES LES LECTURES DE LA TRANSACTION SONT EFFECTUÉES EN PREMIER
                        const claimRef = admin.firestore().collection('cashback_claims').doc(receiptHash);
                        const claimDoc = await transaction.get(claimRef);
                        if (claimDoc.exists) {
                            throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été scanné et validé.');
                        }
                const secondaryClaimRef = secondaryDtHash
                    ? admin.firestore().collection('cashback_claims').doc(secondaryDtHash)
                    : null;
                if (secondaryClaimRef) {
                    const secondaryClaimDoc = await transaction.get(secondaryClaimRef);
                    if (secondaryClaimDoc.exists) {
                        throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été scanné et validé.');
                    }
                }

                        const imageClaimRef = imageHash ? admin.firestore().collection('cashback_claims').doc(`img_${imageHash}`) : null;
                        if (imageClaimRef) {
                            const imageClaimDoc = await transaction.get(imageClaimRef);
                            if (imageClaimDoc.exists) {
                                throw new HttpsError('already-exists', 'Cette photo de ticket de caisse a déjà été utilisée.');
                            }
                        }
                const imageClaimRef = imageHash ? admin.firestore().collection('cashback_claims').doc(`img_${imageHash}`) : null;
                if (imageClaimRef) {
                    const imageClaimDoc = await transaction.get(imageClaimRef);
                    if (imageClaimDoc.exists) {
                        throw new HttpsError('already-exists', 'Cette photo de ticket de caisse a déjà été utilisée.');
                    }
                    const challengeProofImgDoc = await transaction.get(
                        admin.firestore().collection('challenge_proof_claims').doc(`img_${imageHash}`)
                    );
                    if (challengeProofImgDoc.exists) {
                        throw new HttpsError('already-exists', 'Ce ticket de caisse a déjà été utilisé pour un défi.');
                    }
                }

                        const userDoc = await transaction.get(userRef);
                        const statsDoc = await transaction.get(statsRef);
                        const storeDoc = await transaction.get(storeRef);

                        if (!userDoc.exists || !storeDoc.exists) {
                            throw new HttpsError('not-found', 'Utilisateur ou magasin introuvable.');
                        }

                        const userData = userDoc.data();
                        const statsData = statsDoc.exists ? statsDoc.data() : {};
                        const storeData = storeDoc.data();

                        // Sécurité anti-fraude : Vérification de la fraîcheur de la date du ticket (vieux tickets rejetés)
                        if (!parsedReceiptDate) {
                            throw new HttpsError('invalid-argument', 'Date du ticket introuvable ou illisible. Veuillez reprendre une photo montrant clairement la date.');
                        }
                        const todayParisStr = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
                        const [tYear, tMonth, tDay] = todayParisStr.split('-').map(Number);
                        const todayParisMidnightMs = Date.UTC(tYear, tMonth - 1, tDay);
                        const ageDays = Math.round((todayParisMidnightMs - parsedReceiptDate.utcMidnightMs) / (24 * 60 * 60 * 1000));
                        const maxReceiptAgeDays = userData.is_vip === true ? 2 : 1; // 24h (aujourd'hui/hier) standard, 48h VIP
                        if (ageDays < -1) {
                            console.warn(`⚠️ [ANTI-FRAUDE DATE] Ticket dans le futur (${parsedReceiptDate.iso}) pour ${userId}`);
                            throw new HttpsError('invalid-argument', 'La date figurant sur le ticket est invalide (date future).');
                        }
                        if (ageDays > maxReceiptAgeDays) {
                            console.warn(`⚠️ [ANTI-FRAUDE DATE] Ticket trop ancien (${parsedReceiptDate.iso}, ${ageDays}j > ${maxReceiptAgeDays}j) pour ${userId}`);
                            throw new HttpsError('failed-precondition', `Ce ticket date du ${ocrData.extracted_date} et est trop ancien pour du cashback (limite : ${maxReceiptAgeDays === 2 ? '48h pour les VIP' : '24h'}).`);
                        }

                        // Sécurité anti-fraude : Le commerçant ne peut pas réclamer de cashback dans sa propre boutique
                        if (storeData.owner_id === userId || storeData.user_id === userId) {
                            throw new HttpsError('permission-denied', 'Vous ne pouvez pas réclamer de cashback dans votre propre magasin.');
                        }

                        // Sécurité anti-fraude : Vérification de la correspondance entre le magasin scanné (OCR) et stores/{storeId}
                        if (ocrData.store_id && String(ocrData.store_id) !== String(storeId)) {
                        // Sécurité anti-fraude : Vérification stricte de la correspondance entre le magasin scanné (OCR) et stores/{storeId}
                        if (!ocrData.store_id || String(ocrData.store_id) !== String(storeId)) {
                            console.warn(`⚠️ [ANTI-FRAUDE CASHBACK] store_id OCR (${ocrData.store_id}) != storeId réclamé (${storeId}) pour ${userId}`);
                            throw new HttpsError('permission-denied', 'Ce ticket de caisse ne correspond pas au magasin sélectionné.');
                        }
                        const normTargetStore = normalizeStoreName(storeData.name);
                        const normOcrStore = normalizeStoreName(ocrData.store_name);
                        const normOcrFound = normalizeStoreName(ocrData.store_name_found);
                        const namesMatch = (a, b) => a.length >= 2 && b.length >= 2 && (a === b || a.includes(b) || b.includes(a));
                        if (normTargetStore.length >= 2) {
                            const matchesExpected = namesMatch(normTargetStore, normOcrStore) || namesMatch(normTargetStore, normOcrFound);
                            if (!matchesExpected) {
                                console.warn(`⚠️ [ANTI-FRAUDE CASHBACK] Magasin OCR ("${ocrData.store_name}" / "${ocrData.store_name_found}") != magasin "${storeData.name}" (${storeId}) pour ${userId}`);
                        if (normTargetStore.length >= 2 && normOcrFound.length >= 2) {
                            if (!namesMatch(normTargetStore, normOcrFound)) {
                                console.warn(`⚠️ [ANTI-FRAUDE CASHBACK] Magasin détecté par l'IA ("${ocrData.store_name_found}") != magasin "${storeData.name}" (${storeId}) pour ${userId}`);
                                throw new HttpsError('permission-denied', 'Le magasin figurant sur le ticket ne correspond pas au magasin sélectionné.');
                            }
                        }

                        let storeUpdates = {};

                        // 1. Calcul des taux (Le serveur récupère les vraies données)
                        let baseRate = (storeData.cashback_rate || 0.05) * 100.0;
                        // 1. Calcul des taux (Le serveur récupère les vraies données avec plafonds de sécurité)
                        const rawBaseRateFraction = Math.min(0.25, Math.max(0.0, Number(storeData.cashback_rate || 0.05)));
                        let baseRate = rawBaseRateFraction * 100.0;
                        if (storeData.is_visibility_boost_enabled) baseRate += 1.0;

                        // Calcul Serveur de la Décroissance Temporelle (Decay) du Boost
                        const storeBoosts = statsData.store_boosts || {};
                        const boostEntry = storeBoosts[storeId];
                        let boostAddon = 0.0;
                        if (boostEntry && boostEntry.amount && boostEntry.last_update) {
                            boostAddon = calculateDecayedBoost(boostEntry.amount, boostEntry.last_update, userData.is_vip === true);
                        }

                        // 2. Calcul de la fidélité depuis user_stats
                        // 2. Calcul de la fidélité depuis user_stats (plafonné à 15% max)
                        let loyaltyDiscount = 0.0;
                        let loyaltyTierLabel = "";
                        const loyaltyProgress = statsData.loyalty_progress || {};
                        const storeProgress = loyaltyProgress[storeId] || { visits: 0, spend: 0 };

                        const rules = storeData.loyalty_rules || [];
                        for (const rule of rules) {
                            const reached = rule.type === 'visit' ? storeProgress.visits >= rule.threshold : storeProgress.spend >= rule.threshold;
                            if (reached && rule.rewardPercent > loyaltyDiscount) {
                                loyaltyDiscount = rule.rewardPercent;
                            const safeRewardPct = Math.min(15.0, Math.max(0.0, Number(rule.rewardPercent) || 0));
                            if (reached && safeRewardPct > loyaltyDiscount) {
                                loyaltyDiscount = safeRewardPct;
                                loyaltyTierLabel = rule.type === 'visit' ? `Palier ${rule.threshold} visites` : `Palier ${rule.threshold}€`;
                            }
                        }

                        const totalRate = baseRate + boostAddon + loyaltyDiscount;
                        const totalRate = Math.min(35.0, baseRate + boostAddon + loyaltyDiscount);
                        const cashbackAmount = amount * (totalRate / 100.0);
                        const commissionCentsToReport = Math.round(cashbackAmount * 100);

                        // 3. Calcul du Bonus de Lames en fonction du Niveau (précision à 2 décimales)
                        const totalLameEarned = Number(userData.total_lame_earned) || 0;
                        const currentLevel = calculateLevelFromLame(totalLameEarned);
                        const levelMultiplier = 1.0 + (currentLevel * 0.01);
                        const lameBonus = roundLames((cashbackAmount * 10) * levelMultiplier);
                        const newTotalLameEarned = roundLames(totalLameEarned + lameBonus);
                        const newLameBalance = roundLames((Number(userData.lame_points) || 0) + lameBonus);

                        // --- 4. TOUTES LES ÉCRITURES SÉCURISÉES DE LA TRANSACTION ---

                        if (Object.keys(storeUpdates).length > 0) {
                            transaction.update(storeRef, storeUpdates);
                        }

                        // Marquer le jeton OCR comme consommé
                        transaction.update(ocrRef, {
                            used: true,
                            claimed_at: admin.firestore.FieldValue.serverTimestamp()
                        });

                        // Enregistrer la réclamation pour éviter le rejeu
                        // Enregistrer la réclamation pour éviter le rejeu (clé primaire + clé secondaire date/heure)
                        transaction.set(claimRef, {
                            user_id: userId,
                            store_id: storeId,
                            amount_spent: amount,
                            raw_amount: rawAmount,
                            is_capped: isCapped,
                            receipt_token: receiptToken,
                            claimed_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                        if (secondaryClaimRef) {
                            transaction.set(secondaryClaimRef, {
                                user_id: userId,
                                store_id: storeId,
                                primary_receipt_hash: receiptHash,
                                claimed_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }
                        if (imageClaimRef) {
                            transaction.set(imageClaimRef, {
                                user_id: userId,
                                store_id: storeId,
                                receipt_hash: receiptHash,
                                claimed_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }

                        // Mise à jour du profil utilisateur (users)
                        const userUpdate = {
                            lame_points: newLameBalance,
                            total_lame_earned: newTotalLameEarned
                        };
                        const computedLevel = checkAndApplyVipStatus(newTotalLameEarned, userUpdate);
                        const effectiveVip = userUpdate.is_vip ?? (userData.is_vip || false);
                        const badgeEval = evaluateAllBadges({
                            totalDistanceKm: Number(userData.total_distance_km) || 0.0,
                            totalTrips: Number(userData.total_trips_count) || 0,
                            totalCalories: Number(userData.total_calories_burned) || 0,
                            friendCount: (userData.friend_ids || []).length,
                            currentLevel: computedLevel,
                            isVip: effectiveVip,
                            consecutiveLogins: Number(statsData.consecutive_logins ?? userData.consecutive_logins ?? 0),
                            existingBadges: userData.unlocked_badges || []
                        });
                        userUpdate.unlocked_badges = badgeEval.allBadges;
                        transaction.update(userRef, userUpdate);

                        // Synchronisation du profil public pour le classement
                        const publicProfileRef = admin.firestore().collection('public_profiles').doc(userId);
                        transaction.set(publicProfileRef, {
                            lame_points: newLameBalance,
                            total_lame_earned: newTotalLameEarned,
                            current_level: userUpdate.current_level || currentLevel,
                            is_vip: effectiveVip,
                            unlocked_badges: badgeEval.allBadges,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });

                        // Mise à jour de la progression de fidélité (user_stats) sans écraser les autres magasins
                        const newVisits = (storeProgress.visits || 0) + 1;
                        const newSpend = (storeProgress.spend || 0) + amount;
                        if (statsDoc.exists) {
                            transaction.update(statsRef, {
                                [`loyalty_progress.${storeId}`]: {
                                    visits: newVisits,
                                    spend: newSpend
                                },
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        } else {
                            transaction.set(statsRef, {
                                loyalty_progress: {
                                    [storeId]: {
                                        visits: newVisits,
                                        spend: newSpend
                                    }
                                },
                                updated_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }

                        // Historique des Lames (ENRICHI)
                        if (lameBonus > 0) {
                            const historyRef = userRef.collection('lame_history').doc();
                            transaction.set(historyRef, {
                                amount: lameBonus,
                                source: `Cashback ${storeData.name || 'Magasin'}`,
                                timestamp: admin.firestore.FieldValue.serverTimestamp(),
                                type: 'cashback',
                                metadata: {
                                    store_id: storeId,
                                    store_name: storeData.name || 'Magasin',
                                    amount_spent_euro: amount,
                                    cashback_earned_euro: cashbackAmount,
                                    receipt_hash: receiptHash,
                                    loyalty_tier: loyaltyTierLabel || null
                                }
                            });
                        }

                        // Historique du Cashback
                        const cbHistoryRef = userRef.collection('cashback_history').doc();
                        transaction.set(cbHistoryRef, {
                            store_id: storeId,
                            store_name: storeData.name || 'Magasin',
                            amount_spent: amount,
                            cashback_amount: cashbackAmount,
                            cashback_rate_applied: totalRate,
                            lame_points_earned: lameBonus,
                            loyalty_tier_applied: loyaltyTierLabel || null,
                            receipt_text_raw: validText,
                            receipt_hash: receiptHash,
                            timestamp: admin.firestore.FieldValue.serverTimestamp()
                        });

                        // Transaction Commerçant & Stats
                        const storeTxRef = storeRef.collection('store_transactions').doc();
                        transaction.set(storeTxRef, {
                            user_id: userId,
                            username: userData.username || 'Anonyme',
                            amount_spent: amount,
                            cashback_given: cashbackAmount,
                            rate_applied: totalRate,
                            loyalty_tier: loyaltyTierLabel || null,
                            timestamp: admin.firestore.FieldValue.serverTimestamp()
                        });

                        transaction.update(storeRef, {
                            totalAmountSpentByUser: admin.firestore.FieldValue.increment(amount),
                            totalCashbackGiven: admin.firestore.FieldValue.increment(cashbackAmount)
                        });

                        return { cashbackAmount, lameBonus, totalRate, is_capped: isCapped, rawAmount, amount, storeName: storeData.name || 'Magasin' };
                    });

            // 5. Notification Push & In-App automatique
            await sendNotification(
                userId,
                "Cashback validé ! 💰",
                `+${transactionResult.lameBonus} Lames créditées (équivalent ${transactionResult.cashbackAmount.toFixed(2)}€ de cashback) pour votre achat chez ${transactionResult.storeName}.`,
                { type: 'cashback', store_id: storeId, cashback_amount: String(transactionResult.cashbackAmount), lame_bonus: String(transactionResult.lameBonus) }
            );

            // 6. Notification email transactionnelle automatique (mail/{mailId})
            try {
                const userEmail = context.auth?.token?.email;
                if (userEmail && transactionResult?.lameBonus) {
                    await admin.firestore().collection('mail').add({
                        to: userEmail,
                        message: {
                            subject: 'Cashback validé sur votre achat WalkMoney !',
                            html: `<p>Bonjour,</p><p>Votre ticket de caisse a été validé avec succès.</p><p>Récompense créditée sur votre compte : <strong>+${transactionResult.lameBonus} Lames</strong> (calculées sur la base de ${transactionResult.cashbackAmount.toFixed(2)}€ de cashback).</p>${transactionResult.is_capped ? '<p><em>Note : Le montant pris en compte pour le cashback est plafonné à 100,00 € par ticket conformément à nos conditions générales.</em></p>' : ''}<p>Bravo pour votre démarche éco-responsable !</p>`
                        },
                        created_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            } catch (mailErr) {
                console.warn("⚠️ Impossible d'enfiler l'email de cashback :", mailErr.message);
            }

            return transactionResult;
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🗑️ NETTOYAGE AUTOMATIQUE PLANIFIÉ (TTL 90 JOURS)
        // ════════════════════════════════════════════════════════════════════════════
        exports.cleanupOldLogs = onSchedule('every 24 hours', async (event) => {
            console.log("🚀 [SCHEDULED] Démarrage du nettoyage automatique des logs (TTL 90 jours)");
            const cutoff = admin.firestore.Timestamp.fromDate(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));

            // Nettoyage limité strictement aux logs éphémères opérationnels (préservation comptable et légale de lame_history et cashback_history)
            const collectionsConfig = [
                { name: 'trip_logs', dateField: 'started_at' },
                { name: 'contest_entries', dateField: 'created_at' },
                { name: 'ocr_validations', dateField: 'created_at' }
            ];

            let totalDeleted = 0;
            for (const config of collectionsConfig) {
                let hasMore = true;
                while (hasMore) {
                    try {
                        const snap = await admin.firestore().collectionGroup(config.name)
                            .where(config.dateField, '<', cutoff)
                            .limit(400)
                            .get();

                        if (snap.empty) {
                            hasMore = false;
                            break;
                        }

                        const batch = admin.firestore().batch();
                        snap.docs.forEach(doc => batch.delete(doc.ref));
                        await batch.commit();
                        totalDeleted += snap.size;

                        if (snap.size < 400) {
                            hasMore = false;
                        }
                    } catch (err) {
                        console.error(`⚠️ Erreur nettoyage collectionGroup '${config.name}':`, err.message);
                        hasMore = false;
                    }
                }
            }
            console.log(`✅ [CLEANUP] Nettoyage terminé. ${totalDeleted} documents anciens supprimés.`);
            return null;
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🛒 FONCTION 1 : CRÉER UN ARTICLE DE BOUTIQUE (Shop Item) - ADMIN ONLY
        // ════════════════════════════════════════════════════════════════════════════
        exports.createShopItem = onCall(async (request) => {
            const data = request.data;
            const context = request;

            verifyAdmin(context);

            const { name, cost_lame, type, icon } = data;

            // Validation des données
            if (!name || typeof cost_lame !== 'number' || cost_lame <= 0 || !type || !icon) {
                throw new HttpsError('invalid-argument', 'Données invalides. Champs requis : name, cost_lame (nombre > 0), type, icon.');
            }

            try {
                const newItemRef = admin.firestore().collection('shop_items').doc();
                const newItemData = {
                    name: name,
                    cost_lame: cost_lame,
                    type: type, // ex: 'Boost', 'Badge', 'Cashback'
                    icon: icon, // ex: 'card_giftcard', 'account_balance_wallet'
                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                };

                await newItemRef.set(newItemData);

                console.log(`✅ Article de boutique créé avec succès : ${newItemRef.id}`);
                return {
                    success: true,
                    itemId: newItemRef.id,
                    message: 'Article ajouté à la boutique avec succès.'
                };
            } catch (error) {
                console.error("❌ Erreur lors de la création de l'article :", error);
                throw new HttpsError('internal', 'Erreur interne lors de la création de l\'article.');
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🎁 FONCTION 2 : CRÉER UNE OFFRE DE RÉCOMPENSE (Reward Offer) - ADMIN ONLY
        // ════════════════════════════════════════════════════════════════════════════
        exports.createRewardOffer = onCall(async (request) => {
            const data = request.data;
            const context = request;

            verifyAdmin(context);

            const {
                title,
                description,
                offer_type,
                eco_cost,
                brand_name,
                is_active = true,
                details_json = {},
                sort_order = 0
            } = data;

            // Validation des données
            if (!title || !offer_type || typeof eco_cost !== 'number' || eco_cost < 0) {
                throw new HttpsError('invalid-argument', 'Données invalides. Champs requis : title, offer_type, eco_cost (nombre >= 0).');
            }

            try {
                const newOfferRef = admin.firestore().collection('rewards').doc();
                const isContestOrAuction =
                    offer_type === 'auction' ||
                    offer_type === 'raffle' ||
                    offer_type === 'contest' ||
                    details_json?.type === 'auction' ||
                    details_json?.type === 'raffle';

                const newOfferData = {
                    title: title,
                    description: description || '',
                    offer_type: offer_type, // ex: 'freeOffer', 'promoCode', 'transfer', 'contest', 'auction', 'raffle', 'campaignDonation'
                    eco_cost: eco_cost,
                    brand_name: brand_name || 'WalkMoney',
                    is_active: is_active,
                    details_json: details_json, // Pour stocker des infos supplémentaires (ex: code promo, lien, etc.)
                    sort_order: sort_order,
                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                };

                if (isContestOrAuction) {
                    newOfferData.status = data.status || 'open';
                    const resolvedSubType = details_json?.type || (offer_type === 'auction' ? 'auction' : (offer_type === 'raffle' ? 'raffle' : undefined));
                    newOfferData.details_json = Object.assign({}, newOfferData.details_json || {}, {
                        contest_id_ref: details_json?.contest_id_ref || newOfferRef.id
                        contest_id_ref: details_json?.contest_id_ref || newOfferRef.id,
                        ...(resolvedSubType ? { type: resolvedSubType } : {})
                    });
                    if (data.end_date || details_json?.end_date) {
                        newOfferData.end_date = data.end_date || details_json.end_date;
                    }
                    if (data.min_bid !== undefined || details_json?.min_bid !== undefined) {
                        newOfferData.min_bid = data.min_bid ?? details_json.min_bid;
                    }
                }

                await newOfferRef.set(newOfferData);

                console.log(`✅ Offre de récompense créée avec succès : ${newOfferRef.id}`);
                return {
                    success: true,
                    offerId: newOfferRef.id,
                    message: 'Offre ajoutée au catalogue de récompenses avec succès.'
                };
            } catch (error) {
                console.error("❌ Erreur lors de la création de l'offre :", error);
                throw new HttpsError('internal', 'Erreur interne lors de la création de l\'offre.');
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🌱 FONCTION AUTOMATIQUE D'INITIALISATION DE CATALOGUE (SEED)
        // ════════════════════════════════════════════════════════════════════════════
        exports.seedInitialOffers = onCall(async (request) => {
            const context = request;
            verifyAdmin(context);

            const shopItems = [
                {
                    id: "boost_mult_1_5",
                    name: "Multiplicateur de Lames x1.5 (24h)",
                    cost_lame: 300,
                    type: "Boost",
                    icon: "bolt",
                    description: "Multiplie vos gains de Lames par 1.5 sur tous vos trajets pendant 24h."
                },
                {
                    id: "boost_mult_2_0",
                    name: "Multiplicateur de Lames x2.0 (24h)",
                    cost_lame: 600,
                    type: "Boost",
                    icon: "flash_on",
                    description: "Double tous vos gains de Lames pendant 24h."
                },
                {
                    id: "badge_eco_warrior",
                    name: "Badge Exclusif Éco-Guerrier",
                    cost_lame: 1000,
                    type: "Badge",
                    icon: "military_tech",
                    description: "Débloque le badge spécial Éco-Guerrier sur votre profil."
                },
                {
                    id: "vip_pass_7d",
                    name: "Pass Premium VIP (7 Jours)",
                    cost_lame: 2500,
                    type: "VIP",
                    icon: "workspace_premium",
                    description: "Profitez de tous les avantages VIP pendant 7 jours."
                },
                {
                    id: "title_eco_ambassador",
                    name: "Titre de Profil Éco-Ambassadeur",
                    cost_lame: 500,
                    type: "Badge",
                    icon: "stars",
                    description: "Affichez fièrement le titre honorifique Éco-Ambassadeur sur votre profil public."
                }
            ];

            const rewardOffers = [
                {
                    id: "offer_promo_biocoop_5eur",
                    title: "Bon de réduction 5€ Biocoop",
                    description: "Valable dès 25€ d'achat dans tous les magasins Biocoop.",
                    brand_name: "Biocoop",
                    offer_type: "promoCode",
                    eco_cost: 1500,
                    is_active: true,
                    sort_order: 1,
                    details_json: { code: "BIOCOOP-ECO5" }
                },
                {
                    id: "offer_decathlon_10eur",
                    title: "Carte Cadeau 10€ Decathlon",
                    description: "E-carte cadeau valable sur tout le site decathlon.fr ou en magasin.",
                    brand_name: "Decathlon",
                    offer_type: "promoCode",
                    eco_cost: 3000,
                    is_active: true,
                    sort_order: 2,
                    details_json: { code: "DECATH-10EUR-7892" }
                },
                {
                    id: "offer_reforestaction_2trees",
                    title: "Don 5€ - Plantation de 2 arbres",
                    description: "Financez la plantation de 2 arbres en forêt française avec Reforest'Action.",
                    brand_name: "Reforest'Action",
                    offer_type: "campaignDonation",
                    eco_cost: 1000,
                    is_active: true,
                    sort_order: 3,
                    details_json: {
                        partner: "Reforest'Action",
                        target_amount_eco: 50000,
                        current_amount_eco: 0
                    }
                },
                {
                    id: "offer_promo_nature_decouvertes",
                    title: "15% de réduction Nature & Découvertes",
                    description: "Remise immédiate en caisse sur vos achats hors promotions.",
                    brand_name: "Nature & Découvertes",
                    offer_type: "promoCode",
                    eco_cost: 2000,
                    is_active: true,
                    sort_order: 4,
                    details_json: { code: "NATURE-ECO15" }
                },
                {
                    id: "raffle_vtt_electrique",
                    title: "Tirage au sort : VTT Électrique",
                    description: "Achetez des tickets de tombola et tentez de remporter ce VTT Électrique !",
                    brand_name: "Grand Tirage WalkMoney",
                    offer_type: "raffle",
                    eco_cost: 500,
                    is_active: true,
                    status: "open",
                    sort_order: 5,
                    details_json: {
                        type: "raffle",
                        product_name: "VTT Électrique Performance",
                        product_image_url: "https://i.imgur.com/gO0A3vT.png",
                        ticket_cost_eco: 500,
                        total_tickets_sold: 120,
                        end_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
                    }
                },
                {
                    id: "raffle_ps5_slim",
                    title: "Tirage au sort : Console PS5 Slim",
                    description: "Tirage au sort exclusif pour gagner une console PS5 Slim 1To !",
                    brand_name: "Grand Tirage WalkMoney",
                    offer_type: "raffle",
                    eco_cost: 200,
                    is_active: true,
                    status: "open",
                    sort_order: 6,
                    details_json: {
                        type: "raffle",
                        product_name: "Console PS5 Slim 1To",
                        product_image_url: "https://i.imgur.com/gO0A3vT.png",
                        ticket_cost_eco: 200,
                        total_tickets_sold: 450,
                        end_date: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString()
                    }
                },
                {
                    id: "CONTEST_AUCTION_AW9",
                    title: "Enchère : Apple Watch Series 9",
                    description: "Misez vos Lames et remportez la montre connectée Apple Watch Series 9 !",
                    brand_name: "Enchères Exclusives",
                    offer_type: "auction",
                    eco_cost: 100,
                    is_active: true,
                    status: "open",
                    sort_order: 7,
                    details_json: {
                        type: "auction",
                        product_name: "Apple Watch Series 9",
                        product_image_url: "https://i.imgur.com/gO0A3vT.png",
                        min_bid: 100,
                        current_highest_bid: 0,
                        end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
                        contest_id_ref: "CONTEST_AUCTION_AW9"
                    }
                }
            ];

            try {
                const batch = admin.firestore().batch();

                // Insertion idempotente avec IDs déterministes
                for (const item of shopItems) {
                    const ref = admin.firestore().collection('shop_items').doc(item.id);
                    batch.set(ref, {
                        ...item,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                }

                for (const offer of rewardOffers) {
                    const ref = admin.firestore().collection('rewards').doc(offer.id);
                    batch.set(ref, {
                        ...offer,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                }

                // Enregistrer l'enchère dans `contests` et `contest_state`
                const auctionRef = admin.firestore().collection('contests').doc("CONTEST_AUCTION_AW9");
                batch.set(auctionRef, {
                    product_name: "Apple Watch Series 9",
                    product_image_url: "https://i.imgur.com/gO0A3vT.png",
                    description: "Misez vos Lames et remportez la montre connectée Apple Watch Series 9 !",
                    min_bid: 100,
                    current_highest_bid: 0,
                    is_active: true,
                    status: "open",
                    end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
                    created_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                const auctionStateRef = admin.firestore().collection('contest_state').doc("CONTEST_AUCTION_AW9");
                batch.set(auctionStateRef, {
                    current_highest_bid: 0,
                    highest_bid: 0,
                    highest_bidder_user_id: null,
                    total_bids: 0,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                await batch.commit();
                console.log("✅ Catalogue initial généré avec succès !");
                return { success: true, message: "Catalogue initial d'offres, d'articles et d'enchères généré avec succès !" };
            } catch (error) {
                console.error("❌ Erreur lors de la génération du catalogue :", error);
                throw new HttpsError('internal', 'Erreur lors de la création du catalogue initial.');
            }
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 📧 ENVOI AUTOMATIQUE D'EMAIL (Remplacement direct de l'extension Firestore)
        // ════════════════════════════════════════════════════════════════════════════
        exports.onMailDocumentCreated = onDocumentCreated({ document: "mail/{mailId}", region: "europe-west1" }, async (event) => {
            const snap = event.data;
            if (!snap) return;

            const emailData = snap.data();

            // Vérifie si l'email a déjà été envoyé pour éviter les doublons
            if (emailData.delivery && emailData.delivery.state === "SUCCESS") {
                return;
            }

            const emailUser = process.env.EMAIL_USER || process.env.SMTP_USER || "contact@walkmoney.com";
            const emailPass = process.env.EMAIL_PASS || process.env.SMTP_PASS || "";

            // 💡 Déplacé ici pour ne PAS ralentir l'initialisation de Firebase
            const transporter = nodemailer.createTransport({
                service: process.env.SMTP_SERVICE || "gmail",
                host: process.env.SMTP_HOST || undefined,
                port: process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : undefined,
                secure: process.env.SMTP_SECURE === "true",
                auth: {
                    user: emailUser,
                    pass: emailPass,
                },
            });

            const mailOptions = {
                from: emailData.from || `"WalkMoney" <${emailUser}>`,
                to: emailData.to,
                subject: emailData.message?.subject || emailData.subject || "Nouvelle notification WalkMoney",
                text: emailData.message?.text || emailData.text || "",
                html: emailData.message?.html || emailData.html || "",
            };

            try {
                const info = await transporter.sendMail(mailOptions);
                console.log(`✅ Email envoyé avec succès (ID: ${event.params.mailId}) : ${info.messageId}`);

                // Met à jour le statut dans Firestore exactement comme le faisait l'extension
                await snap.ref.update({
                    delivery: {
                        state: "SUCCESS",
                        startTime: admin.firestore.FieldValue.serverTimestamp(),
                        endTime: admin.firestore.FieldValue.serverTimestamp(),
                        info: { messageId: info.messageId }
                    }
                });
            } catch (error) {
                console.error(`❌ Échec de l'envoi de l'email (ID: ${event.params.mailId}) :`, error);

                await snap.ref.update({
                    delivery: {
                        state: "ERROR",
                        error: error.message,
                        endTime: admin.firestore.FieldValue.serverTimestamp()
                    }
                });
            }
        });

        // ============================================================================
        // 💳 WEBHOOK REVENUECAT (Google Play In-App Billing)
        // ============================================================================
        exports.revenueCatWebhook = onRequest(async (req, res) => {
            // Clé d'autorisation configurée dans le tableau de bord RevenueCat
            const authHeader = req.headers.authorization;
            if (!process.env.REVENUECAT_WEBHOOK_AUTH || authHeader !== process.env.REVENUECAT_WEBHOOK_AUTH) {
                console.error("❌ Accès webhook RevenueCat non autorisé.");
                return res.status(401).send("Non autorisé");
            }

            const event = req.body?.event;
            if (!event) {
                return res.status(400).send("Données manquantes");
            }

            const userId = event.app_user_id; // L'UID Firebase transmis lors de Purchases.logIn()
            const type = event.type;

            console.log(`📢 Webhook RevenueCat pour l'utilisateur ${userId} : ${type}`);

            if (!userId) {
                return res.status(400).send("app_user_id manquant");
            }

            const userRef = admin.firestore().collection("users").doc(userId);

            try {
                switch (type) {
                    case "INITIAL_PURCHASE":
                    case "RENEWAL":
                    case "UNCANCELLATION":
                        // Activer le statut VIP et débloquer le badge vip_member
                        await userRef.set({
                            is_vip: true,
                            revenuecat_active: true,
                            unlocked_badges: admin.firestore.FieldValue.arrayUnion('vip_member'),
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                        await admin.firestore().collection("public_profiles").doc(userId).set({
                            is_vip: true,
                            unlocked_badges: admin.firestore.FieldValue.arrayUnion('vip_member'),
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                        console.log(`✅ VIP activé pour ${userId}`);
                        break;

                    case "CANCELLATION":
                    case "EXPIRATION":
                    case "BILLING_ISSUE": {
                        // Vérifier si l'utilisateur est VIP par niveau 30+ ou abonnement Stripe actif
                        const userDoc = await userRef.get();
                        const userData = userDoc.exists ? userDoc.data() : {};
                        const isLevelVip = (userData.current_level || 0) >= 30;
                        const hasStripeVip = userData.stripe_subscription_status === 'active';
                        const keepVip = isLevelVip || hasStripeVip;

                        await userRef.set({
                            is_vip: keepVip,
                            revenuecat_active: false,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                        await admin.firestore().collection("public_profiles").doc(userId).set({
                            is_vip: keepVip,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                        console.log(`🛑 Traitement fin droits RevenueCat pour ${userId} (VIP conservé: ${keepVip})`);
                        break;
                    }

                    default:
                        break;
                }

                res.status(200).send({ received: true });
            } catch (error) {
                console.error("❌ Erreur traitement Webhook RevenueCat :", error);
                res.status(500).send("Erreur serveur");
            }
        });

        /**
         * Envoie une demande d'ami sécurisée côté serveur
         */
        exports.sendFriendRequest = onCall(async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
            }
            const currentUserId = request.auth.uid;
            const { friendId } = request.data || {};

            if (!friendId || typeof friendId !== 'string') {
                throw new HttpsError('invalid-argument', 'Identifiant ami manquant ou invalide.');
            }

            if (friendId === currentUserId) {
                throw new HttpsError('invalid-argument', 'Vous ne pouvez pas vous ajouter vous-même en ami.');
            }

            const db = admin.firestore();
            const friendRef = db.collection('users').doc(friendId);
            const currentUserRef = db.collection('users').doc(currentUserId);

            await db.runTransaction(async (t) => {
                const friendDoc = await t.get(friendRef);
                if (!friendDoc.exists) {
                    throw new HttpsError('not-found', 'Utilisateur cible introuvable.');
                }

                const friendData = friendDoc.data() || {};
                const received = friendData.friend_requests_received || [];
                const existingFriends = friendData.friend_ids || [];

                if (existingFriends.includes(currentUserId)) {
                    throw new HttpsError('already-exists', 'Vous êtes déjà amis.');
                }

                if (!received.includes(currentUserId)) {
                    t.update(friendRef, {
                        friend_requests_received: admin.firestore.FieldValue.arrayUnion(currentUserId),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    });
                }

                t.update(currentUserRef, {
                    friend_requests_sent: admin.firestore.FieldValue.arrayUnion(friendId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
            });

            try {
                const senderDoc = await currentUserRef.get();
                const senderName = senderDoc.exists ? (senderDoc.data()?.username || 'Un utilisateur') : 'Un utilisateur';
                await sendNotification(
                    friendId,
                    "Nouvelle demande d'ami 👥",
                    `${senderName} souhaite devenir votre ami sur WalkMoney.`,
                    { type: 'friend_request', sender_id: currentUserId }
                );
            } catch (_) { }

            return { success: true };
        });

        // ============================================================================
        // 👑 RÉSILIATION DU STATUT VIP PAR L'UTILISATEUR (Sécurisé côté serveur)
        // ============================================================================
        exports.cancelVipSubscription = onCall(async (request) => {
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Authentification requise.');
            }
            const uid = request.auth.uid;
            const userRef = admin.firestore().collection('users').doc(uid);
            const userDoc = await userRef.get();
            if (!userDoc.exists) {
                throw new HttpsError('not-found', 'Utilisateur introuvable.');
            }

            const userData = userDoc.data();
            const isLevelVip = (userData.current_level || 0) >= 30;
            if (isLevelVip) {
                return { success: true, message: "Abonnement révoqué, statut VIP conservé grâce à votre niveau 30+ !" };
            }

            await userRef.update({
                is_vip: false,
                revenuecat_active: false,
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            });

            await admin.firestore().collection('public_profiles').doc(uid).set({
                is_vip: false,
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            console.log(`👑 Statut VIP révoqué avec succès par le serveur pour ${uid}`);
            return { success: true };
        });

        // ============================================================================
        // 🗺️ PROXY SÉCURISÉ GOOGLE DIRECTIONS (Protection de la clé API)
        // ============================================================================
        exports.getDirectionsProxy = onCall(async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Authentification requise pour calculer un itinéraire.');
            }
            const { origin, destination, mode, arrivalTime, departureTime } = request.data || {};
            if (!origin || !destination) {
                throw new HttpsError('invalid-argument', 'Origine et destination requises.');
            }

            const apiKey = process.env.GOOGLE_MAPS_SERVER_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
            if (!apiKey) {
                throw new HttpsError('failed-precondition', 'Clé API Google Directions non configurée sur le serveur.');
            }

            try {
                const params = new URLSearchParams({
                    origin: String(origin),
                    destination: String(destination),
                    mode: mode || 'walking',
                    language: 'fr',
                    key: apiKey,
                });

                if (arrivalTime) params.append('arrival_time', String(arrivalTime));
                if (departureTime) params.append('departure_time', String(departureTime));
                if (mode === 'transit' || request.data?.alternatives) params.append('alternatives', 'true');

                const response = await fetch(`https://maps.googleapis.com/maps/api/directions/json?${params.toString()}`);
                if (!response.ok) {
                    throw new HttpsError('internal', `Erreur HTTP Google API: ${response.status}`);
                }
                const data = await response.json();
                return data;
            } catch (err) {
                console.error('Erreur proxy Directions:', err);
                throw new HttpsError('internal', 'Impossible de récupérer les directions via le serveur.');
            }
        });

        // ============================================================================
        // 🏆 CLÔTURE AUTOMATIQUE DES ENCHÈRES ET TIRAGE DES LOTERIES (Item 48, 49)
        // ============================================================================
        exports.closeExpiredAuctionsAndRaffles = onSchedule('every 15 minutes', async (event) => {
            console.log("🚀 [SCHEDULED] Vérification des enchères et loteries expirées...");

            try {
                // 1. Clôture des enchères (rewards et contests de type 'auction')
                const openAuctions = await admin.firestore().collection('rewards')
                // Requête unique pour toutes les offres ouvertes (enchères + loteries)
                const openRewards = await admin.firestore().collection('rewards')
                    .where('status', '==', 'open')
                    .get();

                for (const doc of openAuctions.docs) {
                for (const doc of openRewards.docs) {
                    const data = doc.data();
                    const isAuction = data.offer_type === 'auction' || data.type === 'auction' || data.details_json?.type === 'auction';
                    if (!isAuction) continue;
                    const isRaffle = !isAuction && (data.offer_type === 'raffle' || data.type === 'raffle' || data.details_json?.type === 'raffle');
                    if (!isAuction && !isRaffle) continue;

                    const rawEndDate = data.end_date || data.details_json?.end_date;
                    let isExpired = false;
                    if (rawEndDate) {
                        const endMillis = typeof rawEndDate.toMillis === 'function' ? rawEndDate.toMillis() : new Date(rawEndDate).getTime();
                        if (!isNaN(endMillis) && endMillis <= Date.now()) {
                            isExpired = true;
                        }
                    }
                    if (!isExpired) continue;

                    if (isExpired) {
                        const contestStateRef = admin.firestore().collection('contest_state').doc(doc.id);
                        const stateDoc = await contestStateRef.get();
                        const stateData = stateDoc.exists ? stateDoc.data() : {};
                        const winnerId = stateData.highest_bidder_user_id || data.highest_bidder_user_id;
                        const winningBid = stateData.highest_bid || data.current_highest_bid || 0;
                    // Résolution canonique de l'ID de concours (aligné avec AuctionScreen / placeBid)
                    const contestId = data.details_json?.contest_id_ref || doc.id;

                        await doc.ref.update({
                            status: 'completed',
                            is_active: false,
                            winner_user_id: winnerId || null,
                            winning_bid: winningBid,
                            closed_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                        const contestDocRef = admin.firestore().collection('contests').doc(doc.id);
                        const contestSnap = await contestDocRef.get();
                        if (contestSnap.exists) {
                            await contestDocRef.update({
                    if (isAuction) {
                        const contestStateRef = admin.firestore().collection('contest_state').doc(contestId);
                        const contestDocRef = admin.firestore().collection('contests').doc(contestId);

                        const txResult = await admin.firestore().runTransaction(async (transaction) => {
                            const freshDoc = await transaction.get(doc.ref);
                            if (!freshDoc.exists || freshDoc.data()?.status !== 'open') {
                                return { alreadyClosed: true };
                            }
                            const [stateDoc, contestSnap] = await Promise.all([
                                transaction.get(contestStateRef),
                                transaction.get(contestDocRef)
                            ]);
                            const stateData = stateDoc.exists ? stateDoc.data() : {};
                            const winnerId = stateData.highest_bidder_user_id || data.highest_bidder_user_id || null;
                            const winningBid = stateData.highest_bid || data.current_highest_bid || 0;

                            transaction.update(doc.ref, {
                                status: 'completed',
                                is_active: false,
                                winner_user_id: winnerId || null,
                                winner_user_id: winnerId,
                                winning_bid: winningBid,
                                closed_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }
                            if (contestSnap.exists) {
                                transaction.update(contestDocRef, {
                                    status: 'completed',
                                    is_active: false,
                                    winner_user_id: winnerId,
                                    winning_bid: winningBid,
                                    closed_at: admin.firestore.FieldValue.serverTimestamp()
                                });
                            }
                            if (winnerId) {
                                const claimRef = admin.firestore().collection('user_claimed_offers').doc();
                                transaction.set(claimRef, {
                                    user_id: winnerId,
                                    reward_id: doc.id,
                                    details: { offer_title: data.title || data.product_name || 'Enchère WalkMoney', winning_bid: winningBid },
                                    claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                                    status: 'approved'
                                });
                            }
                            return { alreadyClosed: false, winnerId, winningBid };
                        });

                        if (txResult.alreadyClosed) continue;
                        const { winnerId, winningBid } = txResult;

                        if (winnerId) {
                            await admin.firestore().collection('user_claimed_offers').add({
                                user_id: winnerId,
                                reward_id: doc.id,
                                details: { offer_title: data.title || data.product_name || 'Enchère WalkMoney', winning_bid: winningBid },
                                claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                                status: 'approved'
                            });

                            // Email de confirmation au gagnant
                            const winnerDoc = await admin.firestore().collection('users').doc(winnerId).get();
                            const winnerEmail = winnerDoc.exists ? winnerDoc.data()?.email : null;
                            const safeTitle = esc(data.title || data.product_name || 'Enchère');
                            if (winnerEmail) {
                                await admin.firestore().collection('mail').add({
                                    to: winnerEmail,
                                    message: {
                                        subject: '🏆 Félicitations, vous avez remporté l\'enchère WalkMoney !',
                                        html: `<p>Félicitations ! Vous avez remporté l'enchère pour <strong>${safeTitle}</strong> avec une mise de <strong>${winningBid} Lames</strong>.</p>`
                                    },
                                    created_at: admin.firestore.FieldValue.serverTimestamp()
                                });
                            }

                            // 📧 Notification administrateur à support.parrel@gmail.com
                            await admin.firestore().collection('mail').add({
                                to: 'support.parrel@gmail.com',
                                message: {
                                    subject: `🏆 [WalkMoney Concours] Enchère remportée : ${safeTitle}`,
                                    html: `<h2>Enchère clôturée avec succès</h2>
                                   <p><strong>Identifiant de l'offre :</strong> ${esc(doc.id)}</p>
                                   <p><strong>Produit / Titre :</strong> ${safeTitle}</p>
                                   <p><strong>Gagnant (UID) :</strong> ${esc(winnerId)}</p>
                                   <p><strong>Email Gagnant :</strong> ${esc(winnerEmail || 'Non communiqué')}</p>
                                   <p><strong>Mise finale gagnante :</strong> ${winningBid} Lames</p>
                                   <p><strong>Date de clôture :</strong> ${new Date().toISOString()}</p>`
                                },
                                created_at: admin.firestore.FieldValue.serverTimestamp()
                            });

                            await sendNotification(
                                winnerId,
                                "🏆 Enchère remportée !",
                                `Félicitations ! Vous avez remporté l'enchère pour : ${data.title || data.product_name || 'Enchère'} avec ${winningBid} Lames.`,
                                { type: 'auction_won', reward_id: doc.id }
                            );
                        }
                        console.log(`✅ Enchère ${doc.id} clôturée avec succès. Gagnant : ${winnerId}`);
                    }
                }

                // 2. Tirage au sort des loteries (raffles)
                const openRaffles = await admin.firestore().collection('rewards')
                    .where('status', '==', 'open')
                    .get();

                for (const doc of openRaffles.docs) {
                    const data = doc.data();
                    const isRaffle = data.offer_type === 'raffle' || data.type === 'raffle' || data.details_json?.type === 'raffle';
                    if (!isRaffle) continue;

                    const rawEndDate = data.end_date || data.details_json?.end_date;
                    let isExpired = false;
                    if (rawEndDate) {
                        const endMillis = typeof rawEndDate.toMillis === 'function' ? rawEndDate.toMillis() : new Date(rawEndDate).getTime();
                        if (!isNaN(endMillis) && endMillis <= Date.now()) {
                            isExpired = true;
                        }
                    }

                    if (isExpired) {
                        console.log(`✅ Enchère ${doc.id} (contestId: ${contestId}) clôturée avec succès. Gagnant : ${winnerId}`);
                    } else if (isRaffle) {
                        const entriesSnap = await admin.firestore().collection('contest_entries')
                            .where('contest_id', '==', doc.id)
                            .where('contest_id', '==', contestId)
                            .get();

                        let winnerId = null;
                        let totalTickets = 0;
                        if (!entriesSnap.empty) {
                            for (const entryDoc of entriesSnap.docs) {
                                const ed = entryDoc.data();
                                const cnt = Math.max(1, Number(ed.submission_data?.ticket_count ?? ed.ticket_count ?? 1));
                                totalTickets += cnt;
                            }
                            const crypto = require('crypto');
                            const winningTicket = crypto.randomInt(0, totalTickets);
                            let acc = 0;
                            for (const entryDoc of entriesSnap.docs) {
                                const ed = entryDoc.data();
                                const cnt = Math.max(1, Number(ed.submission_data?.ticket_count ?? ed.ticket_count ?? 1));
                                acc += cnt;
                                if (winningTicket < acc) {
                                    winnerId = ed.user_id;
                                    break;
                                }
                            }
                        }

                        await doc.ref.update({
                            status: 'completed',
                            is_active: false,
                            winner_user_id: winnerId || null,
                            closed_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                        const raffleContestRef = admin.firestore().collection('contests').doc(doc.id);
                        const raffleContestSnap = await raffleContestRef.get();
                        if (raffleContestSnap.exists) {
                            await raffleContestRef.update({
                        const raffleContestRef = admin.firestore().collection('contests').doc(contestId);
                        const txResult = await admin.firestore().runTransaction(async (transaction) => {
                            const freshDoc = await transaction.get(doc.ref);
                            if (!freshDoc.exists || freshDoc.data()?.status !== 'open') {
                                return { alreadyClosed: true };
                            }
                            const raffleContestSnap = await transaction.get(raffleContestRef);
                            transaction.update(doc.ref, {
                                status: 'completed',
                                is_active: false,
                                winner_user_id: winnerId || null,
                                closed_at: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }
                            if (raffleContestSnap.exists) {
                                transaction.update(raffleContestRef, {
                                    status: 'completed',
                                    is_active: false,
                                    winner_user_id: winnerId || null,
                                    closed_at: admin.firestore.FieldValue.serverTimestamp()
                                });
                            }
                            if (winnerId) {
                                const claimRef = admin.firestore().collection('user_claimed_offers').doc();
                                transaction.set(claimRef, {
                                    user_id: winnerId,
                                    reward_id: doc.id,
                                    details: { offer_title: data.title || 'Loterie WalkMoney' },
                                    claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                                    status: 'approved'
                                });
                            }
                            return { alreadyClosed: false };
                        });

                        if (txResult.alreadyClosed) continue;

                        if (winnerId) {
                            await admin.firestore().collection('user_claimed_offers').add({
                                user_id: winnerId,
                                reward_id: doc.id,
                                details: { offer_title: data.title || 'Loterie WalkMoney' },
                                claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                                status: 'approved'
                            });

                            const winnerDoc = await admin.firestore().collection('users').doc(winnerId).get();
                            const winnerEmail = winnerDoc.exists ? winnerDoc.data()?.email : null;
                            const safeTitle = esc(data.title || 'Loterie WalkMoney');
                            if (winnerEmail) {
                                await admin.firestore().collection('mail').add({
                                    to: winnerEmail,
                                    message: {
                                        subject: '🎉 Félicitations, vous avez gagné le tirage au sort WalkMoney !',
                                        html: `<p>Félicitations ! Vous avez été tiré(e) au sort pour le lot : <strong>${safeTitle}</strong>.</p>`
                                    },
                                    created_at: admin.firestore.FieldValue.serverTimestamp()
                                });
                            }

                            // 📧 Notification administrateur à support.parrel@gmail.com
                            await admin.firestore().collection('mail').add({
                                to: 'support.parrel@gmail.com',
                                message: {
                                    subject: `🎉 [WalkMoney Concours] Tirage au sort gagnant : ${safeTitle}`,
                                    html: `<h2>Tirage au sort clôturé</h2>
                                   <p><strong>Identifiant du concours :</strong> ${esc(doc.id)}</p>
                                   <p><strong>Lot :</strong> ${safeTitle}</p>
                                   <p><strong>Gagnant (UID) :</strong> ${esc(winnerId)}</p>
                                   <p><strong>Email Gagnant :</strong> ${esc(winnerEmail || 'Non communiqué')}</p>
                                   <p><strong>Nombre total de tickets en jeu :</strong> ${totalTickets}</p>
                                   <p><strong>Date de tirage :</strong> ${new Date().toISOString()}</p>`
                                },
                                created_at: admin.firestore.FieldValue.serverTimestamp()
                            });

                            await sendNotification(
                                winnerId,
                                "🎉 Tirage au sort gagnant !",
                                `Félicitations ! Vous avez été tiré(e) au sort pour le lot : ${data.title || 'Loterie WalkMoney'} !`,
                                { type: 'raffle_won', reward_id: doc.id }
                            );
                        }
                        console.log(`✅ Loterie ${doc.id} tirée au sort. Gagnant : ${winnerId}`);
                        console.log(`✅ Loterie ${doc.id} (contestId: ${contestId}) tirée au sort. Gagnant : ${winnerId}`);
                    }
                }
            } catch (e) {
                console.error("❌ Erreur closeExpiredAuctionsAndRaffles :", e);
            }
            return null;
        });

        // ============================================================================
        // 👥 GESTION SÉCURISÉE DES AMIS (Item 61)
        // ============================================================================
        exports.acceptFriendRequest = onCall(async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) throw new HttpsError('unauthenticated', 'Non authentifié.');
            const currentUserId = request.auth.uid;
            const { friendId } = request.data || {};
            if (!friendId) throw new HttpsError('invalid-argument', 'Identifiant ami manquant.');

            const db = admin.firestore();
            const currentUserRef = db.collection('users').doc(currentUserId);
            const friendRef = db.collection('users').doc(friendId);

            await db.runTransaction(async (t) => {
                const userDoc = await t.get(currentUserRef);
                const friendDoc = await t.get(friendRef);
                if (!userDoc.exists || !friendDoc.exists) throw new HttpsError('not-found', 'Profil introuvable.');

                const userFriendsCount = (userDoc.data()?.friend_ids || []).length + 1;
                const friendFriendsCount = (friendDoc.data()?.friend_ids || []).length + 1;

                const userUpdate = {
                    friend_requests_received: admin.firestore.FieldValue.arrayRemove(friendId),
                    friend_ids: admin.firestore.FieldValue.arrayUnion(friendId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                };
                if (userFriendsCount >= 10) {
                    userUpdate.unlocked_badges = admin.firestore.FieldValue.arrayUnion('social_butterfly');
                    t.set(db.collection('public_profiles').doc(currentUserId), {
                        unlocked_badges: admin.firestore.FieldValue.arrayUnion('social_butterfly'),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                }
                t.update(currentUserRef, userUpdate);

                const friendUpdate = {
                    friend_requests_sent: admin.firestore.FieldValue.arrayRemove(currentUserId),
                    friend_ids: admin.firestore.FieldValue.arrayUnion(currentUserId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                };
                if (friendFriendsCount >= 10) {
                    friendUpdate.unlocked_badges = admin.firestore.FieldValue.arrayUnion('social_butterfly');
                    t.set(db.collection('public_profiles').doc(friendId), {
                        unlocked_badges: admin.firestore.FieldValue.arrayUnion('social_butterfly'),
                        updated_at: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                }
                t.update(friendRef, friendUpdate);
            });

            try {
                const receiverDoc = await currentUserRef.get();
                const receiverName = receiverDoc.exists ? (receiverDoc.data()?.username || 'Votre ami') : 'Votre ami';
                await sendNotification(
                    friendId,
                    "Demande d'ami acceptée 🎉",
                    `${receiverName} a accepté votre demande d'ami sur WalkMoney !`,
                    { type: 'friend_accepted', friend_id: currentUserId }
                );
            } catch (_) { }

            return { success: true };
        });

        exports.rejectFriendRequest = onCall(async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) throw new HttpsError('unauthenticated', 'Non authentifié.');
            const currentUserId = request.auth.uid;
            const { friendId } = request.data || {};
            if (!friendId) throw new HttpsError('invalid-argument', 'Identifiant ami manquant.');

            const db = admin.firestore();
            const currentUserRef = db.collection('users').doc(currentUserId);
            const friendRef = db.collection('users').doc(friendId);

            await db.runTransaction(async (t) => {
                t.update(currentUserRef, {
                    friend_requests_received: admin.firestore.FieldValue.arrayRemove(friendId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
                t.update(friendRef, {
                    friend_requests_sent: admin.firestore.FieldValue.arrayRemove(currentUserId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
            });
            return { success: true };
        });

        exports.removeFriend = onCall(async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) throw new HttpsError('unauthenticated', 'Non authentifié.');
            const currentUserId = request.auth.uid;
            const { friendId } = request.data || {};
            if (!friendId) throw new HttpsError('invalid-argument', 'Identifiant ami manquant.');

            const db = admin.firestore();
            const currentUserRef = db.collection('users').doc(currentUserId);
            const friendRef = db.collection('users').doc(friendId);

            await db.runTransaction(async (t) => {
                t.update(currentUserRef, {
                    friend_ids: admin.firestore.FieldValue.arrayRemove(friendId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
                t.update(friendRef, {
                    friend_ids: admin.firestore.FieldValue.arrayRemove(currentUserId),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });
            });
            return { success: true };
        });

        /**
         * Attribution sécurisée du Super Défi (5000 Lames)
         * Vérifie côté serveur que tous les défis du cycle de 14 jours sont validés et non rejoués.
         */
        exports.claimSuperChallengeBonus = onCall({ enforceAppCheck: false }, async (request) => {
            await assertAppVersionValid(request);
            if (!request.auth) throw new HttpsError('unauthenticated', 'Authentification requise.');
            await verifyEmailVerified(request);
            const userId = request.auth.uid;
            const rawCycleIds = Array.isArray(request.data?.cycleChallengeIds)
                ? request.data.cycleChallengeIds.map(id => String(id)).filter(id => id.includes('poi_'))
                : [];
            const SUPER_BONUS = 5000;
            const MIN_REQUIRED_CHALLENGES = 8;
            const db = admin.firestore();
            const userRef = db.collection('users').doc(userId);
            const statsRef = db.collection('user_stats').doc(userId);

            return await db.runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                const statsDoc = await transaction.get(statsRef);

                if (!userDoc.exists) {
                    throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                }

                const statsData = statsDoc.exists ? statsDoc.data() : {};
                if (statsData.super_challenge_bonus_claimed === true) {
                    throw new HttpsError('failed-precondition', 'Le Super Défi a déjà été réclamé pour ce cycle de 14 jours.');
                }

                // Vérification des user_challenges du cycle en cours uniquement
                const challengesSnap = await db.collection('user_challenges')
                    .where('user_id', '==', userId)
                    .get();

                if (challengesSnap.empty) {
                    throw new HttpsError('failed-precondition', 'Aucun défi trouvé dans votre progression.');
                }

                const lastRefreshMs = statsData.last_challenges_refresh?.toMillis
                    ? statsData.last_challenges_refresh.toMillis()
                    : 0;
                const cycleIdSet = new Set(rawCycleIds);

                const completedPoiIds = new Set();
                challengesSnap.forEach(doc => {
                    const data = doc.data();
                    if (data.title && data.title.includes('BONUS')) return;
                    const cId = String(data.challenge_id || doc.id);
                    if (!cId.includes('poi_')) return;

                    // Si le client fournit la liste des IDs du cycle actuel, filtrer sur ce cycle
                    if (cycleIdSet.size > 0 && !cycleIdSet.has(cId)) return;

                    // TOUJOURS ignorer les défis terminés avant le début du cycle actuel (même si cycleIdSet est fourni)
                    const completedAtMs = data.completed_at?.toMillis ? data.completed_at.toMillis() : 0;
                    if (lastRefreshMs > 0 && (completedAtMs <= 0 || completedAtMs < lastRefreshMs)) {
                        return;
                    }

                    // Sécurité : seuls les champs certifiés côté serveur par validateTrip font foi
                    const isCompleted =
                        data.reward_already_credited === true ||
                        data.status === 'rewardClaimed';

                    if (isCompleted) {
                        completedPoiIds.add(cId);
                    }
                });

                const requiredTotal = cycleIdSet.size >= MIN_REQUIRED_CHALLENGES ? cycleIdSet.size : MIN_REQUIRED_CHALLENGES;
                const completedChallenges = completedPoiIds.size;

                if (completedChallenges < requiredTotal) {
                    throw new HttpsError('permission-denied', `Tous les défis du cycle ne sont pas encore complétés (${completedChallenges}/${requiredTotal}).`);
                }

                const userData = userDoc.data() || {};
                const currentLame = Number(userData.lame_points) || 0;
                const currentTotalEarned = Number(userData.total_lame_earned) || 0;
                const newLame = roundLames(currentLame + SUPER_BONUS);
                const newTotalEarned = roundLames(currentTotalEarned + SUPER_BONUS);

                const userUpdate = {
                    lame_points: newLame,
                    total_lame_earned: newTotalEarned,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                };
                const computedLevel = checkAndApplyVipStatus(newTotalEarned, userUpdate);
                const effectiveVip = userUpdate.is_vip ?? (userData.is_vip || false);
                const badgeEval = evaluateAllBadges({
                    totalDistanceKm: Number(userData.total_distance_km) || 0.0,
                    totalTrips: Number(userData.total_trips_count) || 0,
                    totalCalories: Number(userData.total_calories_burned) || 0,
                    friendCount: (userData.friend_ids || []).length,
                    currentLevel: computedLevel,
                    isVip: effectiveVip,
                    consecutiveLogins: Number(statsData.consecutive_logins ?? userData.consecutive_logins ?? 0),
                    existingBadges: userData.unlocked_badges || []
                });
                userUpdate.unlocked_badges = badgeEval.allBadges;

                // Crédit atomique des 5000 Lames + mise à jour niveau/VIP/badges
                transaction.update(userRef, userUpdate);

                transaction.set(statsRef, {
                    super_challenge_bonus_claimed: true,
                    super_challenge_claimed_at: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                // Mise à jour profil public
                const pubRef = db.collection('public_profiles').doc(userId);
                transaction.set(pubRef, {
                    lame_points: newLame,
                    total_lame_earned: newTotalEarned,
                    current_level: userUpdate.current_level || userData.current_level || 1,
                    is_vip: effectiveVip,
                    unlocked_badges: badgeEval.allBadges,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });

                // Historique
                const historyRef = db.collection('users').doc(userId).collection('lame_history').doc();
                transaction.set(historyRef, {
                    amount: SUPER_BONUS,
                    points: SUPER_BONUS,
                    source: 'Super Défi - Bonus Final',
                    type: 'super_challenge',
                    timestamp: admin.firestore.FieldValue.serverTimestamp(),
                    created_at: admin.firestore.FieldValue.serverTimestamp()
                });

                return { success: true, bonus_amount: SUPER_BONUS };
            });
        });

        /**
         * Actualisation du cycle de défis de 14 jours contrôlée côté serveur
         */
        exports.refreshChallengesCycle = onCall({ enforceAppCheck: false }, async (request) => {
            if (!request.auth) throw new HttpsError('unauthenticated', 'Authentification requise.');
            const userId = request.auth.uid;
            const db = admin.firestore();
            const statsRef = db.collection('user_stats').doc(userId);
            const statsDoc = await statsRef.get();
            const statsData = statsDoc.exists ? statsDoc.data() : {};

            const lastRefresh = statsData.last_challenges_refresh ? statsData.last_challenges_refresh.toDate() : null;
            const now = new Date();
            const CYCLE_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

            if (lastRefresh && (now.getTime() - lastRefresh.getTime() < CYCLE_DURATION_MS - 60000)) {
                const remainingHours = Math.ceil((CYCLE_DURATION_MS - (now.getTime() - lastRefresh.getTime())) / (3600 * 1000));
                throw new HttpsError('failed-precondition', `Le cycle de 14 jours est toujours actif (reste environ ${remainingHours}h).`);
            }

            await statsRef.set({
                last_challenges_refresh: admin.firestore.FieldValue.serverTimestamp(),
                super_challenge_bonus_claimed: false,
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            // Nettoyage serveur des anciens défis locaux POI du cycle précédent (les règles Firestore bloquent la suppression client)
            try {
                const oldPoiSnap = await db.collection('user_challenges')
                    .where('user_id', '==', userId)
                    .get();
                const poiDocs = oldPoiSnap.docs.filter(d => String(d.data()?.challenge_id || d.id).includes('poi_'));
                if (poiDocs.length > 0) {
                    const chunks = chunkArray(poiDocs, 400);
                    for (const chunk of chunks) {
                        const b = db.batch();
                        chunk.forEach(doc => b.delete(doc.ref));
                        await b.commit();
                    }
                }
            } catch (cleanErr) {
                console.warn(`⚠️ Erreur nettoyage POI user_challenges pour ${userId}:`, cleanErr.message);
            }

            return { refreshed: true, timestamp: now.toISOString() };
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🔒 VÉRIFICATION & RÉSERVATION PSEUDO À L'INSCRIPTION (Serveur Atomique)
        // ════════════════════════════════════════════════════════════════════════════
        // ════════════════════════════════════════════════════════════════════════════
        // 🔍 VÉRIFICATION DISPONIBILITÉ PSEUDO (Accessible sans authentification)
        // ════════════════════════════════════════════════════════════════════════════
        exports.checkUsernameAvailable = onCall(async (request) => {
            verifyAppCheck(request);

            const rawUsername = (request.data?.username || '').trim();

            if (rawUsername.length < 3 || rawUsername.length > 20) {
                throw new HttpsError('invalid-argument', 'Le pseudo doit comporter entre 3 et 20 caractères.');
            }
            const usernameRegex = /^[a-zA-Z0-9_]+$/;
            if (!usernameRegex.test(rawUsername)) {
                throw new HttpsError('invalid-argument', 'Le pseudo ne peut contenir que des lettres, chiffres et tirets bas (_).');
            }

            const cleanUsername = rawUsername.toLowerCase();
            const usernameDoc = await admin.firestore().collection('usernames').doc(cleanUsername).get();

            return {
                available: !usernameDoc.exists,
                username: rawUsername
            };
        });

        exports.claimInitialUsername = onCall(async (request) => {
            try {
                verifyAppCheck(request);
            } catch (_) {
                console.warn("⚠️ App Check non validé pour claimInitialUsername (mode permissif)");
            }
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
            }

            const userId = request.auth.uid;
            const rawUsername = (request.data?.username || '').trim();
            const rawCountry = typeof request.data?.country === 'string' ? request.data.country.trim().substring(0, 60) : '';
            const initialCountry = rawCountry.length >= 2 ? rawCountry : 'Monde';

            // Validation du format du pseudo
            if (rawUsername.length < 3 || rawUsername.length > 20) {
                throw new HttpsError('invalid-argument', 'Le pseudo doit comporter entre 3 et 20 caractères.');
            }
            const usernameRegex = /^[a-zA-Z0-9_]+$/;
            if (!usernameRegex.test(rawUsername)) {
                throw new HttpsError('invalid-argument', 'Le pseudo ne peut contenir que des lettres, chiffres et tirets bas (_).');
            }

            const cleanUsername = rawUsername.toLowerCase();
            const db = admin.firestore();

            return await db.runTransaction(async (transaction) => {
                const usernameRef = db.collection('usernames').doc(cleanUsername);
                const usernameDoc = await transaction.get(usernameRef);

                // VÉRIFICATION SERVEUR ATOMIQUE
                if (usernameDoc.exists && usernameDoc.data().uid !== userId) {
                    throw new HttpsError('already-exists', 'Ce pseudo est déjà pris. Veuillez en choisir un autre.');
                }

                // Vérifier l'existence préalable pour ne jamais écraser un profil existant
                const userRef = db.collection('users').doc(userId);
                const publicProfileRef = db.collection('public_profiles').doc(userId);
                const [existingUserDoc, existingPublicDoc] = await Promise.all([
                    transaction.get(userRef),
                    transaction.get(publicProfileRef),
                ]);

                // Réservation du pseudo
                transaction.set(usernameRef, {
                    uid: userId,
                    username: rawUsername,
                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                });

                const userEmail = request.auth.token?.email || '';

                // Initialisation complète côté serveur (évite un update client sur champs protégés)
                if (!existingUserDoc.exists) {
                    transaction.set(userRef, {
                        username: rawUsername,
                        email: userEmail,
                        lame_points: 0,
                        total_lame_earned: 0,
                        is_vip: false,
                        role: 'user',
                        consecutive_logins: 0,
                        current_level: 1,
                        next_level_boost: 1.0,
                        total_distance_km: 0.0,
                        total_trips_count: 0,
                        total_calories_burned: 0,
                        country: initialCountry,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    });
                } else {
                    transaction.set(userRef, {
                        username: rawUsername,
                        ...(rawCountry.length >= 2 ? { country: initialCountry } : {}),
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    }, { merge: true });
                }

                if (!existingPublicDoc.exists) {
                    transaction.set(publicProfileRef, {
                        id: userId,
                        username: rawUsername,
                        current_level: 1,
                        is_vip: false,
                        lame_points: 0,
                        country: initialCountry,
                        total_lame_earned: 0,
                        total_distance_km: 0.0,
                        total_trips_count: 0,
                        unlocked_badges: [],
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    });
                } else {
                    transaction.set(publicProfileRef, {
                        username: rawUsername,
                        ...(rawCountry.length >= 2 ? { country: initialCountry } : {}),
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    }, { merge: true });
                }

                return { success: true, username: rawUsername };
            });
        });

        // ════════════════════════════════════════════════════════════════════════════
        // 🔒 MODIFICATION DU PSEUDO (Serveur Atomique avec Libération de l'Ancien)
        // ════════════════════════════════════════════════════════════════════════════
        exports.updateUsername = onCall(async (request) => {
            await assertAppVersionValid(request);
            verifyAppCheck(request);
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
            }

            const userId = request.auth.uid;
            const newUsername = (request.data?.newUsername || '').trim();

            if (newUsername.length < 3 || newUsername.length > 20) {
                throw new HttpsError('invalid-argument', 'Le pseudo doit comporter entre 3 et 20 caractères.');
            }
            const usernameRegex = /^[a-zA-Z0-9_]+$/;
            if (!usernameRegex.test(newUsername)) {
                throw new HttpsError('invalid-argument', 'Le pseudo ne peut contenir que des lettres, chiffres et tirets bas (_).');
            }

            const cleanNew = newUsername.toLowerCase();
            const db = admin.firestore();

            return await db.runTransaction(async (transaction) => {
                const userRef = db.collection('users').doc(userId);
                const userDoc = await transaction.get(userRef);

                if (!userDoc.exists) {
                    throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                }

                const userData = userDoc.data();
                const lastChange = userData.last_username_change;
                if (lastChange && typeof lastChange.toMillis === 'function') {
                    const daysSinceLastChange = (Date.now() - lastChange.toMillis()) / (1000 * 60 * 60 * 24);
                    if (daysSinceLastChange < 30) {
                        const daysRemaining = Math.ceil(30 - daysSinceLastChange);
                        throw new HttpsError('failed-precondition', `Vous pourrez modifier votre pseudo dans ${daysRemaining} jour(s).`);
                    }
                }

                const oldUsername = (userData.username || '').trim();
                const cleanOld = oldUsername.toLowerCase();

                if (cleanNew === cleanOld) {
                    return { success: true, message: 'Le pseudo est identique.' };
                }

                // Vérification de la disponibilité du nouveau pseudo
                const newUsernameRef = db.collection('usernames').doc(cleanNew);
                const newUsernameDoc = await transaction.get(newUsernameRef);

                if (newUsernameDoc.exists && newUsernameDoc.data().uid !== userId) {
                    throw new HttpsError('already-exists', 'Ce pseudo est déjà pris. Veuillez en choisir un autre.');
                }

                // 1. Libérer l'ancien pseudo s'il existait
                if (cleanOld) {
                    const oldUsernameRef = db.collection('usernames').doc(cleanOld);
                    transaction.delete(oldUsernameRef);
                }

                // 2. Bloquer le nouveau pseudo
                transaction.set(newUsernameRef, {
                    uid: userId,
                    username: newUsername,
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                });

                // 3. Mettre à jour `users` et `public_profiles`
                transaction.update(userRef, {
                    username: newUsername,
                    last_username_change: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                });

                const publicProfileRef = db.collection('public_profiles').doc(userId);
                transaction.set(publicProfileRef, {
                    username: newUsername,
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                }, { merge: true });

                return { success: true, newUsername: newUsername };
            });
        });

        // ============================================================================
        // 🔄 REMBOURSEMENT AUTOMATIQUE EN CAS DE REFUS MANUEL D'UNE OFFRE RÉCLAMÉE
        // ============================================================================
        exports.onClaimedOfferRejected = onDocumentUpdated('user_claimed_offers/{claimId}', async (event) => {
            const beforeData = event.data?.before?.data();
            const afterData = event.data?.after?.data();
            if (!beforeData || !afterData) return null;

            if (beforeData.status !== 'rejected' && afterData.status === 'rejected' && afterData.refunded !== true) {
                const userId = afterData.user_id;
                const cost = Number(
                    afterData.details?.claimed_for_lame ??
                    afterData.cost_lame ??
                    afterData.details?.cost_lame ??
                    afterData.amount ??
                    0
                );
                if (!userId || isNaN(cost) || cost <= 0) return null;

                const db = admin.firestore();
                const claimRef = event.data.after.ref;
                const userRef = db.collection('users').doc(userId);
                const publicProfileRef = db.collection('public_profiles').doc(userId);
                const rewardId = afterData.reward_id;
                const rewardRef = (rewardId && rewardId !== 'donation') ? db.collection('rewards').doc(rewardId) : null;
                const freeClaimRef = (rewardId && rewardId !== 'donation')
                    ? userRef.collection('claimed_free_offers').doc(rewardId)
                    : null;
                const offerTitle = afterData.details?.offer_title || afterData.offer_title || 'Offre refusée';

                await db.runTransaction(async (transaction) => {
                    const freshClaim = await transaction.get(claimRef);
                    if (!freshClaim.exists || freshClaim.data()?.refunded === true) return;

                    const userDoc = await transaction.get(userRef);
                    if (!userDoc.exists) return;

                    const rewardDoc = rewardRef ? await transaction.get(rewardRef) : null;

                    const currentLamePoints = Number(userDoc.data()?.lame_points || 0);
                    const newLamePoints = currentLamePoints + cost;
                    const newLamePoints = roundLames(currentLamePoints + cost);

                    transaction.update(userRef, {
                        lame_points: admin.firestore.FieldValue.increment(cost),
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    });
                    transaction.set(publicProfileRef, {
                        lame_points: newLamePoints,
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    }, { merge: true });
                    if (rewardDoc && rewardDoc.exists && typeof rewardDoc.data()?.stock === 'number') {
                        transaction.update(rewardRef, {
                            stock: admin.firestore.FieldValue.increment(1),
                            updated_at: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    }
                    if (freeClaimRef) {
                        transaction.delete(freeClaimRef);
                    }
                    transaction.set(userRef.collection('lame_history').doc(), {
                        amount: cost,
                        source: `Remboursement : ${offerTitle}`,
                        type: 'refund',
                        claim_id: event.params.claimId,
                        timestamp: admin.firestore.FieldValue.serverTimestamp(),
                    });
                    transaction.update(claimRef, {
                        refunded: true,
                        refunded_at: admin.firestore.FieldValue.serverTimestamp(),
                    });
                });

                try {
                    await sendNotification(
                        userId,
                        'Remboursement de vos Lames',
                        `Votre demande "${offerTitle}" a été refusée. ${cost} Lames ont été recréditées sur votre solde.`,
                        { type: 'offer_refund', claim_id: event.params.claimId }
                    );
                } catch (_) { }
                console.log(`✅ [REFUND] ${cost} Lames remboursées à ${userId} pour ${event.params.claimId}`);
            }
            return null;
        });

        // ============================================================================
        // 🏠 MISE À JOUR SÉCURISÉE DE L'ADRESSE DOMICILE (1x/an côté serveur)
        // ============================================================================
        exports.updateHomeAddress = onCall(async (request) => {
            await assertAppVersionValid(request);
            verifyAppCheck(request);
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
            }

            const userId = request.auth.uid;
            const { address, latitude, longitude } = request.data || {};
            const lat = Number(latitude);
            const lng = Number(longitude);
            if (!address || typeof address !== 'string' || isNaN(lat) || isNaN(lng)) {
                throw new HttpsError('invalid-argument', 'Adresse ou coordonnées invalides.');
            }

            const db = admin.firestore();
            const userRef = db.collection('users').doc(userId);

            return await db.runTransaction(async (transaction) => {
                const userDoc = await transaction.get(userRef);
                if (!userDoc.exists) {
                    throw new HttpsError('not-found', 'Profil utilisateur introuvable.');
                }

                const userData = userDoc.data();
                const isVip = userData.is_vip === true;
                const lastChange = userData.last_address_update_time || userData.last_home_address_change;
                if (!isVip && lastChange && typeof lastChange.toMillis === 'function') {
                    const daysSince = (Date.now() - lastChange.toMillis()) / (1000 * 60 * 60 * 24);
                    if (daysSince < 365) {
                        const daysRemaining = Math.ceil(365 - daysSince);
                        throw new HttpsError(
                            'failed-precondition',
                            `Vous pourrez modifier votre adresse de domicile dans ${daysRemaining} jour(s).`
                        );
                    }
                }

                const cleanAddress = address.trim();
                const geoPoint = new admin.firestore.GeoPoint(lat, lng);
                const nowTs = admin.firestore.FieldValue.serverTimestamp();

                // Noms de champs alignés avec le client Flutter (UserProfile.fromFirestore)
                transaction.update(userRef, {
                    home_address_string: cleanAddress,
                    home_address_coordinates: geoPoint,
                    last_address_update_time: nowTs,
                    updated_at: nowTs,
                });

                return { success: true, address: cleanAddress };
            });
        });

        // ============================================================================
        // 🌍 MISE À JOUR SÉCURISÉE DU PROFIL PUBLIC (pays / photo_url)
        // ============================================================================
        exports.updatePublicProfile = onCall(async (request) => {
            verifyAppCheck(request);
            if (!request.auth) {
                throw new HttpsError('unauthenticated', 'Utilisateur non authentifié.');
            }

            const userId = request.auth.uid;
            const { country, photoUrl, clearPhoto } = request.data || {};
            const updates = {};

            if (typeof country === 'string' && country.trim().length >= 2 && country.trim().length <= 60) {
                updates.country = country.trim();
            }
            if (clearPhoto === true || photoUrl === null || photoUrl === '') {
                updates.photo_url = null;
            } else if (typeof photoUrl === 'string' && photoUrl.trim().length > 0 && photoUrl.trim().length <= 1000) {
                const trimmedUrl = photoUrl.trim();
                if (trimmedUrl.startsWith('https://') || trimmedUrl.startsWith('http://')) {
                    updates.photo_url = trimmedUrl;
                }
            }

            if (Object.keys(updates).length === 0) {
                throw new HttpsError('invalid-argument', 'Aucun champ valide à mettre à jour.');
            }

            updates.updated_at = admin.firestore.FieldValue.serverTimestamp();
            const db = admin.firestore();
            const batch = db.batch();
            batch.set(db.collection('users').doc(userId), updates, { merge: true });
            batch.set(db.collection('public_profiles').doc(userId), updates, { merge: true });
            await batch.commit();

            return { success: true };
        });