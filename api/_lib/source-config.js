/**
 * Per-source configuration for form / ctwa / inbound leads.
 * Centralizes model selection and source-specific behavior.
 */

const MODEL_HAIKU = 'claude-haiku-5-5';

const SOURCE_CONFIG = {
  ctwa:    { model: MODEL_HAIKU, prioritas: 'low'  },
  form:    { model: MODEL_HAIKU, prioritas: 'high' },
  inbound: { model: MODEL_HAIKU, prioritas: 'low'  },
};

function getSourceConfig(sumber) {
  return SOURCE_CONFIG[sumber] || SOURCE_CONFIG.inbound;
}

function getChatModel(sumber, userDefaultSumber) {
  const effectiveSumber = userDefaultSumber || sumber;
  return getSourceConfig(effectiveSumber).model;
}

module.exports = {
  MODEL_HAIKU,
  SOURCE_CONFIG,
  getSourceConfig,
  getChatModel,
};
