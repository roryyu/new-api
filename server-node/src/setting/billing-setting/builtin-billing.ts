const deepSeekPeak =
  'weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5 && ((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18))';

const deepSeekFlashExpr =
  `${deepSeekPeak} ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)`;

export const BUILTIN_BILLING_EXPR: Readonly<Record<string, string>> = {
  'gpt-image-2': 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-image-2.5-sunburst': 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-image-2.5-flare': 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-6-astra':
    'len <= 272000 ? tier("standard", p * 10 + c * 50 + cr * 1 + cc * 12.5 + cc12h * 25) : tier("long_context", p * 20 + c * 75 + cr * 2 + cc * 25 + cc12h * 50)',
  'deepseek-flash': deepSeekFlashExpr,
  'deepseek-v4-flash': deepSeekFlashExpr,
  'deepseek-v4-flash-vision-exp': deepSeekFlashExpr,
  'deepseek-v4-pro':
    `${deepSeekPeak} ? tier("peak", p * 1.32 + cr * 0.044 + c * 3.96) : tier("off_peak", p * 0.66 + cr * 0.022 + c * 1.98)`,
  'deepseek-search': 'tier("request", fixed(0.00075))',
  'deepseek-fetch': 'tier("request", fixed(0.00075))',
};
