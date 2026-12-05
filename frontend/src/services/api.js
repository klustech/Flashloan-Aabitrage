// frontend/src/services/api.js

import axios from "axios";
import {
  settingsResponseSchema,
  settingsUpdateSchema,
} from "../validation/settingsSchema";

// The private dashboard server proxies requests and adds API_KEY server-side.
const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || "";

export const API = axios.create({
  baseURL: API_BASE_URL,
  headers: { "X-Requested-With": "XMLHttpRequest" },
});

let authTokenProvider = null;
let unauthorizedHandler = null;

const getHeader = (headers, key) => {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    return headers.get(key);
  }
  const headerKey = Object.keys(headers).find(
    (headerName) => headerName.toLowerCase() === key.toLowerCase()
  );
  return headerKey ? headers[headerKey] : undefined;
};

const setHeader = (config, key, value) => {
  if (!value) return;
  if (!config.headers) {
    config.headers = {};
  }

  if (typeof config.headers.set === "function") {
    if (!config.headers.get || !config.headers.get(key)) {
      config.headers.set(key, value);
    }
  } else {
    const existing = getHeader(config.headers, key);
    if (!existing) {
      config.headers = { ...config.headers, [key]: value };
    }
  }
};

API.interceptors.request.use(async (config) => {
  if (authTokenProvider) {
    try {
      const token = await authTokenProvider();
      if (token) {
        setHeader(config, "Authorization", `Bearer ${token}`);
      }
    } catch (error) {
      console.warn("Failed to acquire auth token", error);
    }
  }

  return config;
});

API.interceptors.response.use(
  (response) => response,
  (error) => {
    if (
      error?.response?.status === 401 &&
      typeof unauthorizedHandler === "function"
    ) {
      unauthorizedHandler(error);
    }
    return Promise.reject(error);
  }
);

export const setAuthTokenProvider = (provider) => {
  authTokenProvider = typeof provider === "function" ? provider : null;
};

// Current access token, or null (private dashboard or signed out). Used by the
// WebSocket client, which cannot send an Authorization header.
export const getAuthToken = async () => {
  if (!authTokenProvider) return null;
  try {
    return (await authTokenProvider()) || null;
  } catch (_) {
    return null;
  }
};

export const setUnauthorizedHandler = (handler) => {
  unauthorizedHandler = typeof handler === "function" ? handler : null;
};

// Get current settings
export const getSettings = async () => {
  const response = await API.get("/api/settings");
  const { _persisted, _settingsFile, ...settings } = response.data;
  return settingsResponseSchema.parse(settings);
};

// Update settings (including minBorrowAmount and simulationInputAmount)
export const updateSettings = async (settings) => {
  const payload = settingsUpdateSchema.parse(settings);

  const response = await API.post("/api/settings", payload);
  const parsedSettings = settingsResponseSchema.parse(response.data.settings);

  return { ...response.data, settings: parsedSettings };
};

// Stop the bot
export const stopBot = async () => {
  const response = await API.post("/api/stop-bot");
  return response.data;
};

// Fetch metrics for dashboard
export const getMetrics = async () => {
  const response = await API.get("/api/metrics-json");
  return response.data;
};

// Fetch recent trades
export const getTradeHistory = async (limit) => {
  const params = {};
  if (Number.isFinite(limit)) {
    params.limit = limit;
  }
  const response = await API.get(
    "/api/trades",
    Object.keys(params).length ? { params } : undefined
  );
  return response.data;
};

// Fetch live arbitrage opportunities
export const getOpportunities = async () => {
  const response = await API.get("/api/opportunities");
  return response.data;
};

// Run profit simulation
export const simulateProfit = async (params) => {
  const response = await API.post("/api/simulate-profit", params);
  return response.data;
};

// Get ML model statistics
export const getMLStats = async () => {
  const response = await API.get("/api/ml-stats");
  return response.data;
};

// Run arbitrage simulation with custom route
export const simulateArbitrage = async (params) => {
  const response = await API.post("/api/simulate-arbitrage", params);
  return response.data;
};

// Get bot status including circuit breaker state
export const getBotStatus = async () => {
  const response = await API.get("/api/bot-status");
  return response.data;
};

// ─────────────────────────────────────────────────────────────────────────────
// Tier-1 Competitive Features API
// ─────────────────────────────────────────────────────────────────────────────
