/**
 * 🚀 SCRIPT D'INJECTION AUTOMATIQUE DE DONNÉES (Shop Items & Rewards)
 * Projet: walkmoney-1cdad
 *
 * Exécution:
 *   cd functions
 *   node seed_offers.js
 */

const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

// Initialisation intelligente : vérifie si serviceAccountKey.json existe dans le dossier
const keyPath = path.join(__dirname, 'serviceAccountKey.json');

if (!admin.apps.length) {
    if (fs.existsSync(keyPath)) {
        console.log("🔑 Clé de compte de service détectée (serviceAccountKey.json)");
        const serviceAccount = require(keyPath);
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
    } else {
        admin.initializeApp({
            projectId: 'walkmoney-1cdad'
        });
    }
}

const db = admin.firestore();

// 🛒 CATALOGUE DES ARTICLES DE BOUTIQUE (shop_items)
const shopItems = [
    {
        id: "boost_mult_1_5",
        name: "Multiplicateur de Lames x1.5 (24h)",
        cost_lame: 300,
        type: "Boost",
        multiplier: 1.5,
        icon: "bolt",
        description: "Multiplie vos gains de Lames par 1.5 sur tous vos trajets pendant 24h."
    },
    {
        id: "boost_mult_2_0",
        name: "Multiplicateur de Lames x2.0 (24h)",
        cost_lame: 600,
        type: "Boost",
        multiplier: 2.0,
        icon: "flash_on",
        description: "Double tous vos gains de Lames pendant 24 heures !"
    },
    {
        id: "badge_eco_warrior",
        name: "Badge Exclusif Éco-Guerrier",
        cost_lame: 1000,
        type: "Badge",
        badge_id: "eco_warrior",
        icon: "military_tech",
        description: "Débloque le badge spécial Éco-Guerrier affiché sur votre profil."
    },
    {
        id: "vip_pass_7d",
        name: "Pass Premium VIP (7 Jours)",
        cost_lame: 2500,
        type: "VIP",
        icon: "workspace_premium",
        description: "Profitez de tous les avantages VIP pendant 7 jours complets."
    },
    {
        id: "title_eco_ambassador",
        name: "Titre de Profil Éco-Ambassadeur",
        cost_lame: 500,
        type: "Badge",
        badge_id: "eco_ambassador",
        icon: "stars",
        description: "Affichez fièrement le titre honorifique Éco-Ambassadeur sur votre profil public."
    }
];

// 🎁 CATALOGUE DES OFFRES DE RÉCOMPENSES (rewards)
const rewardOffers = [
    {
        id: "reward_amazon_10",
        title: "Carte Cadeau Amazon 10€",
        description: "E-carte cadeau Amazon de 10€ valable sur tout le site amazon.fr, envoyée par e-mail.",
        brand_name: "Amazon",
        offer_type: "giftCard",
        eco_cost: 3000,
        value_text: "Carte cadeau 10€",
        image_url: "assets/images/gift_cards/amazon_10.png",
        is_active: true,
        sort_order: 1,
        details_json: {
            link: "https://www.amazon.fr",
            terms: "Code envoyé par e-mail après validation. Valable sur amazon.fr."
        }
    },
    {
        id: "reward_amazon_20",
        title: "Carte Cadeau Amazon 20€",
        description: "E-carte cadeau Amazon de 20€ valable sur tout le site amazon.fr, envoyée par e-mail.",
        brand_name: "Amazon",
        offer_type: "giftCard",
        eco_cost: 6000,
        value_text: "Carte cadeau 20€",
        image_url: "assets/images/gift_cards/amazon_20.png",
        is_active: true,
        sort_order: 2,
        details_json: {
            link: "https://www.amazon.fr",
            terms: "Code envoyé par e-mail après validation. Valable sur amazon.fr."
        }
    },
    {
        id: "reward_decathlon_10",
        title: "Carte Cadeau 10€ Decathlon",
        description: "E-carte cadeau valable sur tout le site decathlon.fr ou en magasin.",
        brand_name: "Decathlon",
        offer_type: "giftCard",
        eco_cost: 3000,
        value_text: "Carte cadeau 10€",
        image_url: "assets/images/gift_cards/decathlon_10.png",
        is_active: true,
        sort_order: 3,
        details_json: {
            code: "DECATH-10EUR-7892",
            link: "https://www.decathlon.fr"
        }
    },
    {
        id: "reward_biocoop_5",
        title: "Bon de réduction 5€ Biocoop",
        description: "Valable dès 25€ d'achat dans tous les magasins Biocoop participants.",
        brand_name: "Biocoop",
        offer_type: "promoCode",
        eco_cost: 1500,
        value_text: "5€ de réduction",
        image_url: "assets/images/gift_cards/biocoop_5.png",
        is_active: true,
        sort_order: 4,
        details_json: {
            code: "BIOCOOP-ECO5",
            terms: "Un seul code par passage en caisse. Expire sous 30 jours."
        }
    },
    {
        id: "reward_nature_decouvertes_15",
        title: "15% de réduction Nature & Découvertes",
        description: "Remise immédiate en caisse sur vos achats hors promotions.",
        brand_name: "Nature & Découvertes",
        offer_type: "promoCode",
        eco_cost: 2000,
        value_text: "-15% en magasin",
        image_url: "assets/images/gift_cards/nature_decouvertes_15.png",
        is_active: true,
        sort_order: 5,
        details_json: {
            code: "NATURE-ECO15"
        }
    },
    {
        id: "reward_reforest_action",
        title: "Plantation d'arbres - Reforest'Action",
        description: "Soutenez la reforestation en France ! Donnez le montant de Lames que vous souhaitez pour contribuer à la plantation de nouveaux arbres.",
        brand_name: "Reforest'Action",
        offer_type: "campaignDonation",
        eco_cost: 10,
        value_text: "Montant libre",
        image_url: "https://images.unsplash.com/photo-1542601906990-b4d3fb778b09?auto=format&fit=crop&w=900&q=80",
        is_active: true,
        sort_order: 6,
        details_json: {
            partner: "Reforest'Action",
            impact: "Montant libre • Plantation d'arbres",
            target_amount_eco: 50000,
            current_amount_eco: 0,
            current_donors: 0
        }
    },
    {
        id: "reward_solidarite_sociale",
        title: "Solidarité Sociale - Aide & Repas",
        description: "Soutenez les personnes en situation de précarité avec le Secours Populaire. Donnez le montant de Lames que vous souhaitez pour financer des repas et aides d'urgence.",
        brand_name: "Secours Populaire",
        offer_type: "campaignDonation",
        eco_cost: 10,
        value_text: "Montant libre",
        image_url: "https://images.unsplash.com/photo-1593113598332-cd288d649433?auto=format&fit=crop&w=900&q=80",
        is_active: true,
        sort_order: 7,
        details_json: {
            partner: "Secours Populaire",
            impact: "Montant libre • Solidarité sociale",
            target_amount_eco: 50000,
            current_amount_eco: 0,
            current_donors: 0
        }
    },
    {
        id: "CONTEST_RAFFLE_VTT",
        title: "Tirage au sort : VTT Électrique",
        description: "Achetez des tickets de tombola et tentez de remporter ce VTT Électrique !",
        brand_name: "Grand Tirage WalkMoney",
        offer_type: "contest",
        status: "open",
        eco_cost: 500,
        is_active: false,
        sort_order: 8,
        end_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        details_json: {
            type: "raffle",
            contest_id_ref: "CONTEST_RAFFLE_VTT",
            product_name: "VTT Électrique Performance",
            product_image_url: "https://i.imgur.com/gO0A3vT.png",
            ticket_cost_eco: 500,
            total_tickets_sold: 0,
            end_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
        }
    },
    {
        id: "CONTEST_RAFFLE_PS5",
        title: "Tirage au sort : Console PS5 Slim",
        description: "Tirage au sort exclusif pour gagner une console PS5 Slim 1To !",
        brand_name: "Grand Tirage WalkMoney",
        offer_type: "contest",
        status: "open",
        eco_cost: 200,
        is_active: false,
        sort_order: 9,
        end_date: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString(),
        details_json: {
            type: "raffle",
            contest_id_ref: "CONTEST_RAFFLE_PS5",
            product_name: "Console PS5 Slim 1To",
            product_image_url: "https://i.imgur.com/gO0A3vT.png",
            ticket_cost_eco: 200,
            total_tickets_sold: 0,
            end_date: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString()
        }
    },
    {
        id: "CONTEST_AUCTION_AW9",
        title: "Enchère : Apple Watch Series 9",
        description: "Misez vos Lames et remportez la montre connectée Apple Watch Series 9 !",
        brand_name: "Enchères Exclusives",
        offer_type: "contest",
        status: "open",
        eco_cost: 100,
        is_active: false,
        sort_order: 10,
        end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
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

async function seedDatabase() {
    console.log("🌱 [START] Démarrage de l'injection des offres et articles...");

    try {
        // 1. Injection dans `shop_items` (idempotente avec IDs déterministes)
        console.log("\n🛒 Injection dans la collection 'shop_items'...");
        for (const item of shopItems) {
            const { id, ...itemPayload } = item;
            const docRef = id
                ? db.collection('shop_items').doc(id)
                : db.collection('shop_items').doc();
            await docRef.set({
                ...itemPayload,
                created_at: admin.firestore.FieldValue.serverTimestamp(),
                updated_at: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        console.log(`  ✅ Article ajouté : "${item.name}" (ID: ${docRef.id})`);
    }

        // 2. Injection dans `rewards` (idempotente avec IDs déterministes)
        console.log("\n🎁 Injection dans la collection 'rewards'...");
    for (const offer of rewardOffers) {
        const { id, ...offerPayload } = offer;
        const docRef = id
            ? db.collection('rewards').doc(id)
            : db.collection('rewards').doc();
        await docRef.set({
            ...offerPayload,
            created_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    console.log(`  ✅ Offre ajoutée : "${offer.title}" (ID: ${docRef.id})`);
}

// 3. Injection dans `contests` et `contest_state` pour les enchères
console.log("\n🏆 Injection des détails de l'enchère dans 'contests' & 'contest_state'...");
const auctionContestId = "CONTEST_AUCTION_AW9";


await db.collection('contests').doc(auctionContestId).set({
    product_name: "Apple Watch Series 9",
    product_image_url: "https://i.imgur.com/gO0A3vT.png",
    description: "Misez vos Lames et remportez la montre connectée Apple Watch Series 9 !",
    min_bid: 100,
    current_highest_bid: 0,
    status: "open",
    is_active: true,
    end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: admin.firestore.FieldValue.serverTimestamp()
}, { merge: true });

await db.collection('contest_state').doc(auctionContestId).set({
    current_highest_bid: 0,
    highest_bid: 0,
    highest_bidder_user_id: null,
    total_bids: 0,
    updated_at: admin.firestore.FieldValue.serverTimestamp()
}, { merge: true });

console.log(`  ✅ Enchère initialisée dans 'contests' & 'contest_state' (ID: ${auctionContestId})`);

console.log("\n✨ [SUCCESS] Injection terminée avec succès ! Vos articles, offres et enchères sont en ligne.");
process.exit(0);
    } catch (error) {
    console.error("\n❌ [ERROR] Échec lors de l'injection :", error.message);
    console.error("💡 Assurez-vous d'être connecté via 'gcloud auth application-default login' ou d'avoir configuré GOOGLE_APPLICATION_CREDENTIALS.");
    process.exit(1);
}
}

seedDatabase();
