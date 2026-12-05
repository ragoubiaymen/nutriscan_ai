import { analyzeMealImageServer } from '../../server/vision.js';

const API_BASE = '/api';

function cleanKey(k) {
  return typeof k === 'string' ? k.trim().replace(/^["']+|["']+$/g, '').trim() : '';
}

// Helper générique fetch avec gestion robuste des erreurs
async function request(endpoint, options = {}) {
  const geminiKey = cleanKey(localStorage.getItem('nutrivision_gemini_key') || '');
  const headers = {
    'Content-Type': 'application/json',
    ...(geminiKey ? { 'x-gemini-key': geminiKey } : {}),
    ...(options.headers || {})
  };

  try {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      headers
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error(errData.error || `Erreur serveur (${response.status})`);
      err.status = response.status;
      throw err;
    }

    return await response.json();
  } catch (error) {
    console.warn(`Requête ${endpoint} échouée :`, error.message);
    throw error;
  }
}

export const api = {
  // PROFIL & PHYSIOLOGIE
  async getProfile() {
    return request('/profile');
  },

  async saveProfile(profileData) {
    return request('/profile', {
      method: 'POST',
      body: JSON.stringify(profileData)
    });
  },

  // JOURNAL DES REPAS
  async getMeals(dateStr) {
    return request(`/meals?date=${encodeURIComponent(dateStr)}`);
  },

  async addMeal(mealData) {
    return request('/meals', {
      method: 'POST',
      body: JSON.stringify(mealData)
    });
  },

  async deleteMeal(mealId) {
    return request(`/meals/${encodeURIComponent(mealId)}`, {
      method: 'DELETE'
    });
  },

  // SUIVI EAU & POIDS
  async updateWater(dateStr, amountMl) {
    return request('/daily/water', {
      method: 'POST',
      body: JSON.stringify({ date: dateStr, amountMl })
    });
  },

  async updateWeight(dateStr, weightKg) {
    return request('/daily/weight', {
      method: 'POST',
      body: JSON.stringify({ date: dateStr, weightKg })
    });
  },

  async updateActivity(dateStr, burnedCalories) {
    return request('/daily/activity', {
      method: 'POST',
      body: JSON.stringify({ date: dateStr, burnedCalories })
    });
  },

  // SCAN VLM & DÉTECTION IA
  async scanMeal(imageDataUrl, userComment = '', customApiKey = '') {
    const apiKey = cleanKey(customApiKey || localStorage.getItem('nutrivision_gemini_key') || '');
    try {
      return await request('/scan', {
        method: 'POST',
        body: JSON.stringify({
          imageDataUrl,
          userComment,
          apiKey
        })
      });
    } catch (serverErr) {
      const msg = String(serverErr.message || '');
      const isKeyInvalid = msg.includes('Clé API Gemini invalide');
      const canFallbackToBrowser = Boolean(apiKey) && !isKeyInvalid && (
        msg.includes('REFERRER') ||
        msg.includes('Referer') ||
        msg.includes('Failed to fetch') ||
        msg.includes('NetworkError') ||
        serverErr.status === 502 ||
        serverErr.status === 503 ||
        serverErr.status === 504 ||
        serverErr.status === 500
      );

      if (!canFallbackToBrowser) {
        throw serverErr;
      }

      console.warn('Relai /api/scan indisponible ou bloqué par Referrer, exécution VLM directe côté navigateur...');
      const directAnalysis = await analyzeMealImageServer(imageDataUrl, userComment, apiKey);
      const scanId = `scan_local_${Date.now()}`;
      return {
        scanId,
        isMeal: directAnalysis.isMeal !== false,
        edgeCaseWarning: directAnalysis.edgeCaseWarning || null,
        title: directAnalysis.title,
        confidence: directAnalysis.confidence,
        nutriScore: directAnalysis.nutriScore,
        advice: directAnalysis.advice,
        latencyMs: directAnalysis.latencyMs,
        modelUsed: directAnalysis.modelUsed || null,
        source: directAnalysis.source,
        items: (directAnalysis.items || []).map((item, idx) => ({
          id: `det_${scanId}_${idx}`,
          scan_id: scanId,
          name: item.name,
          grams: Number(item.grams) || 100,
          confidence: Number(item.confidence) || 90,
          calories_per_100g: Number(item.caloriesPer100g) || 100,
          protein_per_100g: Number(item.proteinPer100g) || 0,
          carb_per_100g: Number(item.carbPer100g) || 0,
          fat_per_100g: Number(item.fatPer100g) || 0,
          fiber_per_100g: Number(item.fiberPer100g) || 0,
          bbox: item.bbox || null
        }))
      };
    }
  },

  // BOUCLE DE FEEDBACK IA (HUMAN-IN-THE-LOOP)
  async submitFeedback(feedbackList) {
    if (!feedbackList || feedbackList.length === 0) return { recordedCount: 0 };
    return request('/feedback', {
      method: 'POST',
      body: JSON.stringify({ feedbackList })
    });
  },

  // HISTORIQUE & TENDANCES
  async getHistory(periodDays = 30) {
    return request(`/history?period=${periodDays}`);
  },

  // SUPERVISION ADMIN
  async getAdminMetrics() {
    return request('/admin/metrics');
  },

  // CATALOGUE CIQUAL
  async searchCiqual(term = '') {
    return request(`/ciqual/search?q=${encodeURIComponent(term)}`);
  }
};
