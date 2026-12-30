import js from "@eslint/js";
import tseslint from "typescript-eslint";
import vue from "eslint-plugin-vue";
import prettier from "eslint-config-prettier";

const browserGlobals = {
    window: "readonly",
    document: "readonly",
    console: "readonly",
    localStorage: "readonly",
    sessionStorage: "readonly",
    navigator: "readonly",
    fetch: "readonly",
    URL: "readonly",
    FormData: "readonly",
    File: "readonly",
    Blob: "readonly",
    FileReader: "readonly",
    Image: "readonly",
    setTimeout: "readonly",
    setInterval: "readonly",
    clearTimeout: "readonly",
    clearInterval: "readonly",
    requestAnimationFrame: "readonly",
    cancelAnimationFrame: "readonly",
    requestIdleCallback: "readonly",
    cancelIdleCallback: "readonly",
    alert: "readonly",
    confirm: "readonly",
    performance: "readonly",
    PerformanceObserver: "readonly",
    IntersectionObserver: "readonly",
    ResizeObserver: "readonly",
    MutationObserver: "readonly",
    CustomEvent: "readonly",
    Event: "readonly",
    PointerEvent: "readonly",
    MouseEvent: "readonly",
    TouchEvent: "readonly",
    FocusEvent: "readonly",
    SubmitEvent: "readonly",
    DragEvent: "readonly",
    ClipboardEvent: "readonly",
    InputEvent: "readonly",
    KeyboardEvent: "readonly",
    MediaQueryList: "readonly",
    MediaQueryListEvent: "readonly",
    AbortController: "readonly",
    AbortSignal: "readonly",
    BroadcastChannel: "readonly",
    Headers: "readonly",
    Request: "readonly",
    Response: "readonly",
    ReadableStream: "readonly",
    WritableStream: "readonly",
    TransformStream: "readonly",
    URLSearchParams: "readonly",
    Notification: "readonly",
    XMLHttpRequest: "readonly",
    DOMParser: "readonly",
    getComputedStyle: "readonly",
    matchMedia: "readonly",
    structuredClone: "readonly",
    crypto: "readonly",
    atob: "readonly",
    btoa: "readonly",
    TextEncoder: "readonly",
    TextDecoder: "readonly",
    CSS: "readonly",
    Intl: "readonly",
    Element: "readonly",
    Node: "readonly",
    Document: "readonly",
    Window: "readonly",
    HTMLElement: "readonly",
    HTMLDivElement: "readonly",
    HTMLAnchorElement: "readonly",
    HTMLButtonElement: "readonly",
    HTMLInputElement: "readonly",
    HTMLTextAreaElement: "readonly",
    HTMLSelectElement: "readonly",
    HTMLImageElement: "readonly",
    HTMLFormElement: "readonly",
    HTMLCanvasElement: "readonly",
    SVGElement: "readonly",
    Storage: "readonly",
    queueMicrotask: "readonly",
    globalThis: "readonly"
};

const nodeGlobals = {
    process: "readonly",
    Buffer: "readonly",
    __dirname: "readonly",
    __filename: "readonly",
    global: "readonly",
    require: "readonly",
    module: "readonly",
    console: "readonly",
    setTimeout: "readonly",
    clearTimeout: "readonly",
    setInterval: "readonly",
    clearInterval: "readonly",
    URLSearchParams: "readonly",
    WebSocket: "readonly"
};

const testGlobals = {
    describe: "readonly",
    it: "readonly",
    test: "readonly",
    expect: "readonly",
    beforeAll: "readonly",
    beforeEach: "readonly",
    before: "readonly",
    afterAll: "readonly",
    afterEach: "readonly",
    after: "readonly",
    vi: "readonly"
};

// Cloudflare Workers 全局变量（Web Platform APIs）
const workersGlobals = {
    // URL/Fetch APIs
    URL: "readonly",
    Response: "readonly",
    Request: "readonly",
    Headers: "readonly",
    fetch: "readonly",
    FormData: "readonly",
    File: "readonly",
    Blob: "readonly",
    ReadableStream: "readonly",
    WritableStream: "readonly",
    TransformStream: "readonly",
    AbortSignal: "readonly",
    AbortController: "readonly",
    // Crypto & Encoding
    crypto: "readonly",
    TextEncoder: "readonly",
    TextDecoder: "readonly",
    atob: "readonly",
    btoa: "readonly",
    structuredClone: "readonly",
    // Timers
    setTimeout: "readonly",
    setInterval: "readonly",
    clearTimeout: "readonly",
    clearInterval: "readonly",
    queueMicrotask: "readonly",
    URLSearchParams: "readonly",
    // Console & Performance
    console: "readonly",
    performance: "readonly",
    // Workers-specific
    caches: "readonly",
    CompressionStream: "readonly",
    DecompressionStream: "readonly",
    // Node compat (Cloudflare Workers node_compat)
    process: "readonly"
};

const frontendRestrictedSyntax = [
    "warn",
    {
        selector: "Literal[value='material-symbols-outlined']",
        message: "Use AppIcon instead of Material Symbols in production UI."
    },
    {
        selector: "Literal[value='varinfo']",
        message: "Use semantic tokens instead of pseudo token values."
    },
    {
        selector: "Literal[value='varsuccess']",
        message: "Use semantic tokens instead of pseudo token values."
    },
    {
        selector: "Literal[value='vardanger']",
        message: "Use semantic tokens instead of pseudo token values."
    },
    {
        selector: "Literal[value='varwarning']",
        message: "Use semantic tokens instead of pseudo token values."
    }
];

export default [
    // 基础配置
    js.configs.recommended,

    // Vue 3 推荐配置
    ...vue.configs["flat/recommended"].map((config) => {
        if (config.files || !config.rules) {
            return config;
        }
        return {
            ...config,
            files: ["**/*.vue"]
        };
    }),

    // Vue 特定规则（为 <script lang="ts"> 接入 typescript-eslint 子 parser，同时保持纯 JS SFC 100% 兼容）
    {
        files: ["**/*.vue"],
        plugins: {
            "@typescript-eslint": tseslint.plugin
        },
        languageOptions: {
            parserOptions: {
                parser: {
                    ts: tseslint.parser,
                    tsx: tseslint.parser
                },
                extraFileExtensions: [".vue"]
            }
        },
        rules: {
            // 确保 v-for 有 :key
            "vue/require-v-for-key": "error",
            // 组件名多词
            "vue/multi-word-component-names": "off",
            // 禁止未使用的模板变量
            "vue/no-unused-vars": "warn",
            // 属性顺序
            "vue/attributes-order": "warn",
            // 显式审计所有 v-html，确认经 DOMPurify / escapeHtml / 静态图标表消毒后再单行豁免
            "vue/no-v-html": "warn"
        }
    },

    // TypeScript 推荐配置（作用于 src/**/*.ts）
    ...tseslint.configs.recommended.map((config) => ({
        ...config,
        files: ["src/**/*.ts"]
    })),

    // TypeScript 规则（前端）
    {
        files: ["src/**/*.ts"],
        languageOptions: {
            globals: {
                ...browserGlobals
            }
        },
        rules: {
            "no-unused-vars": "off",
            "@typescript-eslint/no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            "@typescript-eslint/no-explicit-any": "warn",
            "prefer-const": "error",
            "no-useless-escape": "error",
            "no-restricted-syntax": frontendRestrictedSyntax,
            "no-console": ["warn", { allow: ["warn", "error"] }],
            "no-debugger": "warn"
        }
    },

    // Vue SFC 规则（兼容纯 JS <script setup> 与 <script setup lang="ts">）
    {
        files: ["src/**/*.vue"],
        languageOptions: {
            globals: {
                ...browserGlobals
            }
        },
        rules: {
            "no-unused-vars": "off",
            "@typescript-eslint/no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            "no-restricted-syntax": frontendRestrictedSyntax,
            "no-console": ["warn", { allow: ["warn", "error"] }],
            "no-debugger": "warn"
        }
    },

    // JavaScript 规则（前端）
    {
        files: ["src/**/*.js"],
        languageOptions: {
            globals: {
                ...browserGlobals
            }
        },
        rules: {
            "no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            "no-restricted-syntax": frontendRestrictedSyntax,
            "no-console": ["warn", { allow: ["warn", "error"] }],
            "no-debugger": "warn"
        }
    },

    // 跨前后端共享纯逻辑层（仅允许 WinterCG 通用内建，禁止隐式依赖 DOM / Node / Workers 专属全局）
    {
        files: ["shared/**/*.js"],
        languageOptions: {
            globals: {
                Intl: "readonly",
                structuredClone: "readonly",
                globalThis: "readonly",
                TextEncoder: "readonly",
                TextDecoder: "readonly",
                atob: "readonly",
                btoa: "readonly"
            }
        },
        rules: {
            "no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            "no-console": ["warn", { allow: ["warn", "error"] }],
            "no-debugger": "error"
        }
    },

    {
        files: [
            "src/**/__tests__/**/*.js",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/__tests__/**/*.ts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts"
        ],
        languageOptions: {
            globals: {
                ...browserGlobals,
                ...nodeGlobals,
                ...testGlobals
            }
        }
    },

    {
        files: [
            "functions/**/__tests__/**/*.js",
            "functions/**/*.test.js",
            "functions/**/*.spec.js",
            "scripts/**/*.js",
            "scripts/**/*.mjs",
            "scripts/**/*.cjs",
            "tools/**/*.js",
            "tools/**/*.mjs",
            "test/**/*.js"
        ],
        languageOptions: {
            globals: {
                ...nodeGlobals,
                ...testGlobals,
                ...browserGlobals,
                ...workersGlobals
            }
        },
        rules: {
            "no-console": "off",
            "no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            "no-constant-condition": ["error", { checkLoops: false }]
        }
    },

    // Cloudflare Workers 后端规则
    {
        files: ["functions/**/*.js"],
        languageOptions: {
            globals: workersGlobals
        },
        rules: {
            // 禁止未使用变量
            "no-unused-vars": ["warn", {
                argsIgnorePattern: "^_",
                varsIgnorePattern: "^_",
                caughtErrorsIgnorePattern: "^_"
            }],
            // 允许 console（后端调试需要）
            "no-console": "off",
            // 禁止 debugger
            "no-debugger": "warn",
            // 禁用针对 JS 文件的 vue 误报规则
            "vue/one-component-per-file": "off",
            "vue/component-definition-name-casing": "off"
        }
    },

    // Prettier 兼容（禁用与 Prettier 冲突的规则）
    prettier,

    // 忽略模式
    {
        ignores: [
            "dist/**",
            "node_modules/**",
            "*.min.js",
            "public/**"
        ]
    }
];
