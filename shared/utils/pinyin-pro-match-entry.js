// 仅按需导出 match，保留 Rollup 对 pinyin-pro 其余导出（pinyin/html/polyphonic 等）的完整 Tree-Shaking（313 kB -> ~186 kB）
export { match } from 'pinyin-pro';
