import axios from "axios";
import config from "../config/config";

let baseURL = config.API_BASE_URL || "";
if (!baseURL.endsWith("/api")) {
    baseURL = baseURL.endsWith("/") ? baseURL + "api" : baseURL + "/api";
}

const API_URL = `${baseURL}/email-settings`;

const getAuthHeader = () => {
    const token = localStorage.getItem("token");
    return { Authorization: `Bearer ${token}` };
};

const emailSettingsService = {
    getSettings: async () => {
        const res = await axios.get(API_URL, { headers: getAuthHeader() });
        return res.data;
    },

    updateSettings: async (payload) => {
        const res = await axios.put(API_URL, payload, { headers: getAuthHeader() });
        return res.data;
    },

    getDiagnostics: async () => {
        const res = await axios.get(`${API_URL}/diagnostics`, { headers: getAuthHeader() });
        return res.data;
    },

    testSmtp: async () => {
        const res = await axios.post(`${API_URL}/test-smtp`, {}, { headers: getAuthHeader() });
        return res.data;
    },

    sendTestEmail: async (recipientEmail) => {
        const res = await axios.post(
            `${API_URL}/test-email`,
            { recipientEmail },
            { headers: getAuthHeader() }
        );
        return res.data;
    },

    getLogs: async (params = {}) => {
        const res = await axios.get(`${API_URL}/logs`, {
            headers: getAuthHeader(),
            params,
        });
        return res.data;
    },

    retryLog: async (logId) => {
        const res = await axios.post(`${API_URL}/logs/${logId}/retry`, {}, { headers: getAuthHeader() });
        return res.data;
    },
};

export default emailSettingsService;
