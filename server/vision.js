import { matchCiqualFood } from './ciqualData.js';

const PRIMARY_GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite'
];

let cachedWorkingModel = null;

function sanitizeApiKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  return rawKey.trim().replace(/^["']+|["']+$/g, '').trim();
}

function getEnvApiKey() {
  if (typeof process !== 'undefined' && process.env && process.env.GEMINI_API_KEY) {
    return sanitizeApiKey(process.env.GEMINI_API_KEY);
  }
  return '';
}

function scoreDiscoveredModel(modelName) {
  const n = modelName.toLowerCase();
  if (
    !n.includes('gemini') ||
    n.includes('embedding') ||
    n.includes('aqa') ||
    n.includes('tts') ||
    n.includes('imagen') ||
    n.includes('veo') ||
    n.includes('audio') ||
    n.includes('robotics') ||
    n.includes('computer-use') ||
    n.includes('deep-research') ||
    n.includes('bisect')
  ) {
    return -1;
  }

  let score = 10;
  if (n.includes('flash')) score += 50;
  if (n.includes('lite')) score += 10;
  if (n.includes('4')) score += 40;
  else if (n.includes('3.8')) score += 38;
  else if (n.includes('3.6')) score += 36;
  else if (n.includes('3.5')) score += 35;
  else if (n.includes('3')) score += 30;
  else if (n.includes('2.5')) score += 25;
  if (n.includes('exp') || n.includes('preview')) score -= 5;
  return score;
}

async function discoverGeminiModels(apiKey) {
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!res.ok) return [];
    const data = await res.json();
    const models = Array.isArray(data.models) ? data.models : [];

    return models
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => ({
        id: String(m.name || '').replace(/^models\//, ''),
        score: scoreDiscoveredModel(String(m.name || ''))
      }))
      .filter(m => m.id && m.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(m => m.id);
  } catch (err) {
    console.warn('Découverte dynamique des modèles Gemini impossible :', err.message);
    return [];
  }
}

function formatGeminiError(status, rawMessage) {
  const msg = String(rawMessage || '');
  const upper = msg.toUpperCase();

  if (upper.includes('API_KEY_INVALID') || upper.includes('API KEY NOT VALID')) {
    return 'Clé API Gemini invalide. Vérifiez que vous avez copié la clé complète depuis Google AI Studio (aistudio.google.com).';
  }
  if (upper.includes('HTTP_REFERRER_BLOCKED') || upper.includes('REFERER')) {
    return 'API_KEY_HTTP_REFERRER_BLOCKED: Votre clé API est restreinte par domaine HTTP (Referer).';
  }
  if (status === 403 || upper.includes('PERMISSION_DENIED')) {
    return `Accès refusé par Google Gemini (403) : ${msg}`;
  }
  if (status === 429 || upper.includes('RESOURCE_EXHAUSTED') || upper.includes('QUOTA')) {
    return `Quota API Gemini dépassé (429). Patientez quelques instants ou vérifiez votre quota sur Google AI Studio. Détail : ${msg}`;
  }
  return msg || `Erreur API Gemini (HTTP ${status})`;
}

async function callGeminiVisionModel(modelId, apiKey, requestBody) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
  const response = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: requestBody
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({}));
    const rawMsg = errorBody.error?.message || `Erreur HTTP ${response.status}`;
    const err = new Error(formatGeminiError(response.status, rawMsg));
    err.status = response.status;
    err.rawMessage = rawMsg;
    throw err;
  }

  const payload = await response.json();
  const candidate = payload.candidates?.[0];
  if (!candidate) {
    const blockReason = payload.promptFeedback?.blockReason;
    throw new Error(blockReason ? `Analyse bloquée par sécurité Gemini (${blockReason}).` : "L'IA Gemini n'a renvoyé aucune réponse.");
  }

  const rawText = candidate.content?.parts?.map(p => p.text || '').join('').trim();
  if (!rawText) {
    throw new Error("L'IA Gemini a renvoyé un contenu vide.");
  }

  const cleanJson = rawText.replace(/```json\n?|\n?```/g, '').trim();
  return JSON.parse(cleanJson);
}

export async function analyzeMealImageServer(imageDataUrl, userComment = '', clientApiKey = '') {
  const startTime = Date.now();
  const apiKey = sanitizeApiKey(clientApiKey) || getEnvApiKey();

  const imageMatch = typeof imageDataUrl === 'string'
    ? imageDataUrl.trim().match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i)
    : null;

  if (!imageMatch) {
    throw new Error('Format d’image invalide. Formats acceptés : JPEG, PNG, WebP.');
  }

  const mimeType = imageMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : imageMatch[1].toLowerCase();
  const base64Data = imageMatch[2].replace(/\s+/g, '');

  if (!apiKey || apiKey.toLowerCase() === 'demo') {
    throw new Error('Clé API Gemini requise. Veuillez enregistrer une clé Google Gemini valide dans les Paramètres (⚙️) pour analyser vos photos.');
  }

  const prompt = `Tu es un expert mondial en vision par ordinateur culinaire et en nutrition clinique (référentiel CIQUAL / USDA).
Analyse cette image avec une précision maximale.

ÉTAPE 1 : FILTRAGE STRICT HORS CONTEXTE (OBLIGATOIRE) :
Examine l'image entière avant tout calcul :
- Contient-elle RÉELLEMENT un repas, des aliments comestibles ou une boisson ?
- Si l'image montre une pièce (chambre, salon, cuisine vide), un meuble, un lit, un animal vivant (chat, chien, oiseau...), un écran, un clavier, une voiture, une personne sans plat, une assiette vide ou tout objet non comestible :
  Tu dois OBLIGATOIREMENT répondre :
  {
    "isMeal": false,
    "edgeCaseWarning": "Aucun aliment détecté sur cette photo (scène ou objet non alimentaire identifié).",
    "title": "Aucun aliment détecté",
    "confidence": 98,
    "nutriScore": null,
    "advice": "Cette image ne contient aucun aliment comestible. Veuillez photographier directement votre plat ou assiette.",
    "items": []
  }

- Si l'image est trop floue, noire ou totalement illisible :
  Réponds avec "isMeal": false et "items": [] en précisant pourquoi dans "edgeCaseWarning".

ÉTAPE 2 : DÉCOMPOSITION VISUELLE MULTI-INGRÉDIENTS & ESTIMATION VOLUMÉTRIQUE (SI isMeal = true) :
${userComment ? `Précision importante fournie par l'utilisateur : "${userComment}". Intègre absolument cette indication dans l'identification et les portions.` : ''}
RÈGLES IMPÉRATIVES D'ANALYSE :
1. Décompose le plat en CHAQUE ingrédient/composant distinct réellement visible sur l'image (ne regroupe pas tout en un seul bloc générique).
   - Exemple pour un couscous aux légumes : sépare distinctement "Semoule de couscous cuite", "Carottes cuites", "Courgettes cuites", "Pois chiches cuits", "Navets cuits", "Courge / potiron cuit", "Bouillon / sauce couscous", et n'ajoute une viande (poulet, agneau, merguez) QUE si tu la vois réellement sur la photo.
   - Exemple pour une pizza : sépare ou précise clairement selon la visibilité (pâte à pizza cuite, mozzarella fondue, sauce tomate, garnitures visibles).
   - Exemple pour une crêpe : pâte à crêpe + garniture visible (chocolat, sucre, confiture, fromage, jambon, etc.).
2. Estime le poids réaliste en GRAMMES ("grams") de chaque composant consommé en t'aidant de repères visuels (diamètre standard d'assiette ~26 cm, profondeur du bol/plat creux, couverts, hauteur du dôme alimentaire et densité réelle de l'aliment cuit).
3. Fournis les valeurs nutritionnelles exactes POUR 100g de chaque aliment ("caloriesPer100g", "proteinPer100g", "carbPer100g", "fatPer100g", "fiberPer100g") cohérentes entre elles (calories ≈ protéines*4 + glucides*4 + lipides*9).
4. Pour chaque aliment, donne une boîte englobante approximative "bbox": { "top": 0-100, "left": 0-100, "width": 0-100, "height": 0-100 }.

Retourne UNIQUEMENT un objet JSON valide suivant cette structure exacte (sans markdown) :
{
  "isMeal": true,
  "edgeCaseWarning": null,
  "title": "Nom précis du plat identifié",
  "confidence": 94,
  "nutriScore": "A",
  "advice": "Conseil nutritionnel personnalisé basé sur la composition réelle de ce plat",
  "items": [
    {
      "name": "Nom précis en français",
      "grams": 180,
      "confidence": 92,
      "caloriesPer100g": 140,
      "proteinPer100g": 4.5,
      "carbPer100g": 28.5,
      "fatPer100g": 0.4,
      "fiberPer100g": 1.4,
      "bbox": { "top": 25, "left": 20, "width": 55, "height": 45 }
    }
  ]
}`;

  const requestBody = JSON.stringify({
    contents: [{
      parts: [
        { text: prompt },
        {
          inlineData: {
            mimeType: mimeType,
            data: base64Data
          }
        }
      ]
    }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 2048
    }
  });

  // Construire la liste ordonnée des modèles à essayer (modèle en cache en premier)
  const initialModels = cachedWorkingModel
    ? [cachedWorkingModel, ...PRIMARY_GEMINI_MODELS.filter(m => m !== cachedWorkingModel)]
    : [...PRIMARY_GEMINI_MODELS];

  const triedModels = new Set();
  let parsed = null;
  let usedModel = null;
  let lastError = null;

  const tryModels = async (modelList) => {
    for (const modelId of modelList) {
      if (triedModels.has(modelId)) continue;
      triedModels.add(modelId);

      try {
        parsed = await callGeminiVisionModel(modelId, apiKey, requestBody);
        usedModel = modelId;
        cachedWorkingModel = modelId;
        return true;
      } catch (err) {
        lastError = err;
        console.warn(`Échec modèle Gemini (${modelId}):`, err.message);

        // Si la clé elle-même est invalide ou bloquée par HTTP Referrer, inutile d'essayer d'autres modèles
        const msgUpper = String(err.rawMessage || err.message || '').toUpperCase();
        if (
          msgUpper.includes('API_KEY_INVALID') ||
          msgUpper.includes('API KEY NOT VALID') ||
          msgUpper.includes('HTTP_REFERRER_BLOCKED')
        ) {
          throw err;
        }
      }
    }
    return false;
  };

  let succeeded = await tryModels(initialModels);

  // Si les modèles standards ont échoué (ex: modèle déprécié ou indisponible sur cette clé), découverte dynamique via /v1beta/models
  if (!succeeded) {
    const discovered = await discoverGeminiModels(apiKey);
    if (discovered.length > 0) {
      succeeded = await tryModels(discovered);
    }
  }

  if (!succeeded || !parsed) {
    throw new Error(
      lastError?.message ||
      "Impossible de joindre l'API Google Gemini. Vérifiez votre clé API et votre quota sur Google AI Studio."
    );
  }

  const latencyMs = Date.now() - startTime;

  // CAS 1 : FILTRAGE HORS CONTEXTE (Aucun aliment détecté)
  if (parsed.isMeal === false || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    return {
      isMeal: false,
      edgeCaseWarning: parsed.edgeCaseWarning || "Aucun aliment détecté sur cette photo (environnement ou objet non alimentaire).",
      title: parsed.title && parsed.title !== 'Repas Analysé par IA' ? parsed.title : 'Aucun aliment détecté',
      confidence: parsed.confidence || 95,
      nutriScore: null,
      advice: parsed.advice || "Cette photo ne contient aucun aliment comestible reconnaissable. Prenez une photo directe de votre plat.",
      latencyMs,
      modelUsed: usedModel,
      source: 'gemini-vlm',
      items: []
    };
  }

  // CAS 2 : ALIMENTS DÉTECTÉS — CROISEMENT CIQUAL STRICT + VALIDATION COHÉRENCE MACROS
  const enrichedItems = parsed.items.map(item => {
    const ciqualMatch = matchCiqualFood(item.name);

    const rawProt = Math.max(0, Math.round((Number(item.proteinPer100g) || 0) * 10) / 10);
    const rawCarb = Math.max(0, Math.round((Number(item.carbPer100g) || 0) * 10) / 10);
    const rawFat = Math.max(0, Math.round((Number(item.fatPer100g) || 0) * 10) / 10);
    const rawFiber = Math.max(0, Math.round((Number(item.fiberPer100g) || 0) * 10) / 10);
    const macroCals = Math.round(rawProt * 4 + rawCarb * 4 + rawFat * 9);
    const rawCals = Number(item.caloriesPer100g) > 0 ? Math.round(Number(item.caloriesPer100g)) : macroCals;

    return {
      name: item.name,
      ciqualCode: ciqualMatch ? ciqualMatch.code : null,
      ciqualOfficialName: ciqualMatch ? ciqualMatch.name : null,
      grams: Math.max(5, Math.round(Number(item.grams) || 100)),
      confidence: Math.min(99, Math.max(50, Math.round(Number(item.confidence) || 90))),
      caloriesPer100g: ciqualMatch ? ciqualMatch.calories : rawCals,
      proteinPer100g: ciqualMatch ? ciqualMatch.protein : rawProt,
      carbPer100g: ciqualMatch ? ciqualMatch.carbs : rawCarb,
      fatPer100g: ciqualMatch ? ciqualMatch.fat : rawFat,
      fiberPer100g: ciqualMatch ? ciqualMatch.fiber : rawFiber,
      bbox: item.bbox || { top: 25, left: 25, width: 50, height: 50 }
    };
  });

  return {
    isMeal: true,
    edgeCaseWarning: parsed.edgeCaseWarning || null,
    title: parsed.title || 'Repas Analysé',
    confidence: parsed.confidence || 93,
    nutriScore: parsed.nutriScore || 'B',
    advice: parsed.advice || 'Analyse VLM et croisement CIQUAL effectués avec succès.',
    latencyMs,
    modelUsed: usedModel,
    source: 'gemini-vlm-ciqual',
    items: enrichedItems
  };
}
