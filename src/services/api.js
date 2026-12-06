import { analyzeMealImageServer } from '../../server/vision.js';
import { calculateNutritionTargets } from '../../server/bmr.js';
import { CIQUAL_DATABASE } from '../../server/ciqualData.js';

const API_BASE = '/api';
const STORE_KEY = 'nutrivision_phone_store_v1';

function cleanKey(k) {
  return typeof k === 'string' ? k.trim().replace(/^["']+|["']+$/g, '').trim() : '';
}

function loadLocalStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        goal: parsed.goal || null,
        mealsByDate: parsed.mealsByDate || {},
        dailyLogsByDate: parsed.dailyLogsByDate || {},
        scanStats: parsed.scanStats || { totalScans: 0, totalLatencyMs: 0 },
        feedbackLogs: parsed.feedbackLogs || []
      };
    }
  } catch (e) {
    console.warn('Lecture store local impossible :', e);
  }
  return {
    goal: null,
    mealsByDate: {},
    dailyLogsByDate: {},
    scanStats: { totalScans: 0, totalLatencyMs: 0 },
    feedbackLogs: []
  };
}

function saveLocalStore(store) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch (e) {
    // En cas de quota dépassé par les miniatures photos, alléger les plus anciennes photos
    try {
      const dates = Object.keys(store.mealsByDate).sort();
      for (const d of dates) {
        for (const m of store.mealsByDate[d] || []) {
          if (m.photo_url) {
            m.photo_url = '';
            break;
          }
        }
      }
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch (e2) {
      console.warn('Sauvegarde store local échouée :', e2);
    }
  }
}

function computeDailyLog(store, dateStr) {
  const meals = store.mealsByDate[dateStr] || [];
  const base = store.dailyLogsByDate[dateStr] || {
    user_id: 'usr_default',
    date: dateStr,
    water_ml: 0,
    weight_kg: null,
    burned_active_calories: 0
  };
  let consumed_calories = 0;
  let protein = 0, carbs = 0, fat = 0, fiber = 0;
  meals.forEach(m => {
    consumed_calories += Number(m.total_cals) || 0;
    protein += Number(m.total_protein) || 0;
    carbs += Number(m.total_carbs) || 0;
    fat += Number(m.total_fat) || 0;
    fiber += Number(m.total_fiber) || 0;
  });
  return {
    ...base,
    target_calories: store.goal?.target_calories || 2065,
    consumed_calories,
    consumed_macros: { protein, carbs, fat, fiber }
  };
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
  // PROFIL & PHYSIOLOGIE (persistant sur téléphone + serveur)
  async getProfile() {
    const store = loadLocalStore();
    try {
      const serverData = await request('/profile');
      if (store.goal) {
        return { user: serverData.user, goal: store.goal };
      }
      if (serverData.goal) {
        store.goal = serverData.goal;
        saveLocalStore(store);
      }
      return serverData;
    } catch (err) {
      if (store.goal) {
        return { user: { id: 'usr_default', name: 'Utilisateur Principal' }, goal: store.goal };
      }
      throw err;
    }
  },

  async saveProfile(profileData) {
    const store = loadLocalStore();
    const computed = calculateNutritionTargets(profileData);
    const localGoal = {
      id: store.goal?.id || 'goal_default',
      user_id: 'usr_default',
      gender: profileData.gender,
      age: Number(profileData.age),
      weight: Number(profileData.weight),
      height: Number(profileData.height),
      activity: Number(profileData.activity),
      goal: profileData.goal,
      diet_preference: profileData.dietPreference || 'balanced',
      bmr: computed.bmr,
      tdee: computed.tdee,
      target_calories: profileData.customMacros?.targetCalories || computed.targetCalories,
      target_protein: profileData.customMacros?.protein || computed.macros.protein,
      target_carbs: profileData.customMacros?.carbs || computed.macros.carbs,
      target_fat: profileData.customMacros?.fat || computed.macros.fat,
      target_fiber: profileData.customMacros?.fiber || computed.macros.fiber,
      updated_at: new Date().toISOString()
    };

    try {
      const res = await request('/profile', {
        method: 'POST',
        body: JSON.stringify(profileData)
      });
      store.goal = res.goal || localGoal;
      saveLocalStore(store);
      return res;
    } catch {
      store.goal = localGoal;
      saveLocalStore(store);
      return { success: true, goal: localGoal };
    }
  },

  // JOURNAL DES REPAS
  async getMeals(dateStr) {
    const store = loadLocalStore();
    const hasLocalMeals = Array.isArray(store.mealsByDate[dateStr]);
    const hasLocalLog = Boolean(store.dailyLogsByDate[dateStr]);

    try {
      const serverRes = await request(`/meals?date=${encodeURIComponent(dateStr)}`);
      if (!hasLocalMeals && Array.isArray(serverRes.meals) && serverRes.meals.length > 0) {
        store.mealsByDate[dateStr] = serverRes.meals;
      }
      if (!hasLocalLog && serverRes.dailyLog) {
        store.dailyLogsByDate[dateStr] = {
          ...serverRes.dailyLog,
          water_ml: serverRes.dailyLog.water_ml || 0,
          weight_kg: serverRes.dailyLog.weight_kg || null,
          burned_active_calories: serverRes.dailyLog.burned_active_calories || 0
        };
      }
      saveLocalStore(store);
      return {
        date: dateStr,
        meals: store.mealsByDate[dateStr] || serverRes.meals || [],
        dailyLog: computeDailyLog(store, dateStr)
      };
    } catch {
      return {
        date: dateStr,
        meals: store.mealsByDate[dateStr] || [],
        dailyLog: computeDailyLog(store, dateStr)
      };
    }
  },

  async addMeal(mealData) {
    const store = loadLocalStore();
    const dateStr = mealData.date || new Date().toISOString().split('T')[0];
    let entry = null;

    try {
      const res = await request('/meals', {
        method: 'POST',
        body: JSON.stringify(mealData)
      });
      entry = res.entry;
    } catch {
      entry = {
        id: `entry_${Date.now()}`,
        user_id: 'usr_default',
        date: dateStr,
        meal_type: mealData.mealType || 'lunch',
        title: mealData.title || 'Repas enregistré',
        total_cals: Math.round(Number(mealData.totalCals) || 0),
        total_protein: Math.round(Number(mealData.totalProtein) || 0),
        total_carbs: Math.round(Number(mealData.totalCarbs) || 0),
        total_fat: Math.round(Number(mealData.totalFat) || 0),
        total_fiber: Math.round(Number(mealData.totalFiber) || 0),
        total_weight: Math.round(Number(mealData.totalWeight) || 0),
        photo_url: mealData.photoUrl || '',
        items: mealData.items || [],
        created_at: new Date().toISOString()
      };
    }

    if (!store.mealsByDate[dateStr]) store.mealsByDate[dateStr] = [];
    store.mealsByDate[dateStr].push(entry);
    saveLocalStore(store);
    return { success: true, entry };
  },

  async deleteMeal(mealId) {
    const store = loadLocalStore();
    for (const d of Object.keys(store.mealsByDate)) {
      const before = store.mealsByDate[d].length;
      store.mealsByDate[d] = store.mealsByDate[d].filter(m => m.id !== mealId);
      if (store.mealsByDate[d].length !== before) {
        saveLocalStore(store);
      }
    }
    try {
      return await request(`/meals/${encodeURIComponent(mealId)}`, { method: 'DELETE' });
    } catch {
      return { success: true };
    }
  },

  // SUIVI EAU & POIDS
  async updateWater(dateStr, amountMl) {
    const store = loadLocalStore();
    const current = computeDailyLog(store, dateStr);
    store.dailyLogsByDate[dateStr] = { ...current, water_ml: Math.max(0, Number(amountMl) || 0) };
    saveLocalStore(store);
    try {
      return await request('/daily/water', {
        method: 'POST',
        body: JSON.stringify({ date: dateStr, amountMl })
      });
    } catch {
      return { success: true, waterMl: store.dailyLogsByDate[dateStr].water_ml };
    }
  },

  async updateWeight(dateStr, weightKg) {
    const store = loadLocalStore();
    const current = computeDailyLog(store, dateStr);
    store.dailyLogsByDate[dateStr] = { ...current, weight_kg: Number(weightKg) };
    saveLocalStore(store);
    try {
      return await request('/daily/weight', {
        method: 'POST',
        body: JSON.stringify({ date: dateStr, weightKg })
      });
    } catch {
      return { success: true, weightKg: Number(weightKg) };
    }
  },

  async updateActivity(dateStr, burnedCalories) {
    const store = loadLocalStore();
    const current = computeDailyLog(store, dateStr);
    store.dailyLogsByDate[dateStr] = {
      ...current,
      burned_active_calories: Math.max(0, Number(burnedCalories) || 0)
    };
    saveLocalStore(store);
    try {
      return await request('/daily/activity', {
        method: 'POST',
        body: JSON.stringify({ date: dateStr, burnedCalories })
      });
    } catch {
      return { success: true, burnedCalories: store.dailyLogsByDate[dateStr].burned_active_calories };
    }
  },

  // SCAN VLM & DÉTECTION IA
  async scanMeal(imageDataUrl, userComment = '', customApiKey = '') {
    const apiKey = cleanKey(customApiKey || localStorage.getItem('nutrivision_gemini_key') || '');
    const recordScanStat = (latencyMs) => {
      const store = loadLocalStore();
      store.scanStats.totalScans += 1;
      store.scanStats.totalLatencyMs += Number(latencyMs) || 1000;
      saveLocalStore(store);
    };

    try {
      const res = await request('/scan', {
        method: 'POST',
        body: JSON.stringify({
          imageDataUrl,
          userComment,
          apiKey
        })
      });
      recordScanStat(res.latencyMs);
      return res;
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
      recordScanStat(directAnalysis.latencyMs);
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
    const store = loadLocalStore();
    store.feedbackLogs.push(...feedbackList.map(item => ({
      ...item,
      created_at: new Date().toISOString()
    })));
    saveLocalStore(store);

    try {
      return await request('/feedback', {
        method: 'POST',
        body: JSON.stringify({ feedbackList })
      });
    } catch {
      return { success: true, recordedCount: feedbackList.length };
    }
  },

  // HISTORIQUE & TENDANCES
  async getHistory(periodDays = 30) {
    const store = loadLocalStore();
    let serverHistory = null;
    try {
      serverHistory = await request(`/history?period=${periodDays}`);
    } catch {
      serverHistory = null;
    }

    const result = {
      dates: [],
      calories: [],
      targetCalories: [],
      weights: [],
      mealsGallery: []
    };
    const targetCal = store.goal?.target_calories || 2065;
    const allPhotos = [];

    for (let i = periodDays - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dStr = d.toISOString().split('T')[0];
      const localLog = computeDailyLog(store, dStr);
      const serverIdx = serverHistory?.dates?.indexOf(dStr) ?? -1;

      const cals = localLog.consumed_calories || (serverIdx >= 0 ? serverHistory.calories[serverIdx] : 0) || 0;
      const weight = localLog.weight_kg ?? (serverIdx >= 0 ? serverHistory.weights[serverIdx] : null);

      result.dates.push(dStr);
      result.calories.push(cals);
      result.targetCalories.push(targetCal);
      result.weights.push(weight);
    }

    Object.values(store.mealsByDate).forEach(list => {
      (list || []).forEach(m => {
        if (m.photo_url) allPhotos.push(m);
      });
    });

    if (allPhotos.length === 0 && serverHistory?.mealsGallery?.length) {
      result.mealsGallery = serverHistory.mealsGallery;
    } else {
      result.mealsGallery = allPhotos.slice(-12).reverse();
    }

    return result;
  },

  // SUPERVISION ADMIN
  async getAdminMetrics() {
    const store = loadLocalStore();
    try {
      const serverMetrics = await request('/admin/metrics');
      if (store.scanStats.totalScans > (serverMetrics.totalScans || 0)) {
        const totalScans = store.scanStats.totalScans;
        return {
          ...serverMetrics,
          totalScans,
          avgLatencyMs: Math.round(store.scanStats.totalLatencyMs / totalScans),
          estimatedQuotaUsed: totalScans * 1400,
          estimatedCostUsd: ((totalScans * 1400) / 1000000 * 0.15).toFixed(4)
        };
      }
      return serverMetrics;
    } catch {
      const totalScans = store.scanStats.totalScans;
      const actionsCount = { item_deleted: 0, item_modified: 0, item_added: 0 };
      const freq = {};
      store.feedbackLogs.forEach(l => {
        actionsCount[l.action] = (actionsCount[l.action] || 0) + 1;
        const k = l.originalName || l.finalName;
        if (k) freq[k] = (freq[k] || 0) + 1;
      });
      return {
        totalScans,
        avgLatencyMs: totalScans > 0 ? Math.round(store.scanStats.totalLatencyMs / totalScans) : 0,
        estimatedQuotaUsed: totalScans * 1400,
        estimatedCostUsd: ((totalScans * 1400) / 1000000 * 0.15).toFixed(4),
        feedbackSummary: {
          totalLogs: store.feedbackLogs.length,
          actionsCount,
          topCorrections: Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count }))
        },
        totalCiqualFoods: CIQUAL_DATABASE.length
      };
    }
  },

  // CATALOGUE CIQUAL
  async searchCiqual(term = '') {
    try {
      return await request(`/ciqual/search?q=${encodeURIComponent(term)}`);
    } catch {
      if (!term || !term.trim()) return CIQUAL_DATABASE.slice(0, 25);
      const q = term.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return CIQUAL_DATABASE.filter(item => {
        const name = item.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const cat = item.category.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return name.includes(q) || cat.includes(q);
      }).slice(0, 30);
    }
  }
};
