/* 前端公开配置：只填 anon public key，绝对不要填 service_role key。
   两项留空时，反黑页显示「未配置 Supabase」，并回退读取 antiblack.json。 */
window.SUPABASE_URL = '';
window.SUPABASE_ANON_KEY = '';
