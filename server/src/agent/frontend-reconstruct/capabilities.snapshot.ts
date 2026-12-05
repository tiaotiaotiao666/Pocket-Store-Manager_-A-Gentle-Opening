/**
 * 由 scripts/frontend-capabilities.cjs 从 Base Manifest、Base 页面配置/控制器与 templates/catalog 生成。
 * 请勿手改；更新：node scripts/frontend-capabilities.cjs；校验：node scripts/frontend-capabilities.cjs --check
 */
export const FRONTEND_CAPABILITIES_SNAPSHOT = {
  "version": "frontend-facts.v1",
  "pageIds": [
    "home",
    "menu"
  ],
  "components": {
    "cart-bar": {
      "props": [
        "submitting",
        "totalCents",
        "totalQuantity"
      ],
      "events": [
        "checkout",
        "expand"
      ]
    },
    "cart-panel": {
      "props": [
        "items",
        "submitting",
        "totalCents",
        "totalQuantity",
        "visible"
      ],
      "events": [
        "add",
        "checkout",
        "close",
        "remove"
      ]
    },
    "category-nav": {
      "props": [
        "activeId",
        "categories"
      ],
      "events": [
        "select"
      ]
    },
    "error-banner": {
      "props": [
        "action",
        "message",
        "requestId"
      ],
      "events": [
        "close",
        "retry"
      ]
    },
    "fulfillment-switch": {
      "props": [
        "dineInEnabled",
        "tableCount",
        "tableName",
        "tableRequired",
        "tablesLoading",
        "takeawayEnabled",
        "value"
      ],
      "events": [
        "change"
      ]
    },
    "order-card": {
      "props": [
        "actingId",
        "actingStatus",
        "actionable",
        "order",
        "role"
      ],
      "events": [
        "advance",
        "cancel",
        "open",
        "pay"
      ]
    },
    "product-card": {
      "props": [
        "disabled",
        "product",
        "quantity"
      ],
      "events": [
        "add",
        "openDetail",
        "remove"
      ]
    },
    "product-detail": {
      "props": [
        "product",
        "quantity",
        "visible"
      ],
      "events": [
        "add",
        "close",
        "remove"
      ]
    },
    "state-view": {
      "props": [
        "actionText",
        "description",
        "state",
        "title"
      ],
      "events": [
        "retry"
      ]
    },
    "store-header": {
      "props": [
        "address",
        "businessHours",
        "compact",
        "mode",
        "storeName",
        "tableName"
      ],
      "events": []
    }
  },
  "slots": [
    "home-hero",
    "home-marketing",
    "menu-aside",
    "menu-hero"
  ],
  "actions": [
    "home.goMenu",
    "home.goMerchant",
    "home.goMine",
    "home.goOrders",
    "home.onModeChange",
    "home.onOpenOrder",
    "home.onPickTable",
    "home.onRetry",
    "home.onRetryTables",
    "menu.onCheckout",
    "menu.onDetailAdd",
    "menu.onDetailClose",
    "menu.onDetailRemove",
    "menu.onExpandCart",
    "menu.onModeChange",
    "menu.onOpenDetail",
    "menu.onPanelAdd",
    "menu.onPanelClose",
    "menu.onPanelRemove",
    "menu.onPickTable",
    "menu.onProductAdd",
    "menu.onProductRemove",
    "menu.onRetry",
    "menu.onRetryTables",
    "menu.onSelectCategory"
  ],
  "dataPaths": [
    "cart.count",
    "cart.items",
    "cart.totalCents",
    "home.demoHint",
    "home.identityLabel",
    "home.mode",
    "home.pendingPaymentCount",
    "home.tableName",
    "home.versionNotice",
    "menu.activeCategoryName",
    "menu.categories",
    "menu.detailProduct",
    "menu.detailQuantity",
    "menu.mode",
    "menu.products",
    "menu.tableName",
    "store.address",
    "store.businessHours",
    "store.fulfillment.dineIn",
    "store.fulfillment.takeaway",
    "store.name"
  ],
  "themeTokens": [
    "pageBackground",
    "primaryColor",
    "accentColor",
    "textColor",
    "tabBarBackground",
    "tabBarColor",
    "tabBarSelectedColor"
  ],
  "sizeKeys": [
    "homeHero",
    "productCard",
    "carousel"
  ],
  "pageFacts": {
    "home": {
      "components": [
        "error-banner",
        "fulfillment-switch",
        "order-card",
        "poster-carousel",
        "state-view",
        "store-header"
      ],
      "slots": [
        "home-hero",
        "home-marketing"
      ],
      "dataPaths": [
        "home.demoHint",
        "home.identityLabel",
        "home.mode",
        "home.pendingPaymentCount",
        "home.tableName",
        "home.versionNotice",
        "store.address",
        "store.businessHours",
        "store.fulfillment.dineIn",
        "store.fulfillment.takeaway",
        "store.name"
      ]
    },
    "menu": {
      "components": [
        "cart-bar",
        "cart-panel",
        "category-nav",
        "error-banner",
        "fulfillment-switch",
        "loading-block",
        "product-card",
        "product-detail",
        "state-view",
        "store-header"
      ],
      "slots": [
        "menu-aside",
        "menu-hero"
      ],
      "dataPaths": [
        "cart.count",
        "cart.items",
        "cart.totalCents",
        "menu.activeCategoryName",
        "menu.categories",
        "menu.detailProduct",
        "menu.detailQuantity",
        "menu.mode",
        "menu.products",
        "menu.tableName",
        "store.address",
        "store.businessHours",
        "store.fulfillment.dineIn",
        "store.fulfillment.takeaway",
        "store.name"
      ]
    }
  },
  "keyActions": {
    "home": [
      "home.goMenu",
      "home.goMerchant",
      "home.goMine",
      "home.goOrders",
      "home.onModeChange",
      "home.onOpenOrder",
      "home.onPickTable",
      "home.onRetry",
      "home.onRetryTables"
    ],
    "menu": [
      "menu.onCheckout",
      "menu.onDetailAdd",
      "menu.onDetailClose",
      "menu.onDetailRemove",
      "menu.onExpandCart",
      "menu.onModeChange",
      "menu.onOpenDetail",
      "menu.onPanelAdd",
      "menu.onPanelClose",
      "menu.onPanelRemove",
      "menu.onPickTable",
      "menu.onProductAdd",
      "menu.onProductRemove",
      "menu.onRetry",
      "menu.onRetryTables",
      "menu.onSelectCategory"
    ]
  },
  "requiredActions": {
    "home": [
      "home.goMenu"
    ],
    "menu": [
      "menu.onCheckout"
    ]
  },
  "pageBlueprints": {
    "home": {
      "archetype": "Base WXML/Catalog 同源页面骨架",
      "sections": [
        {
          "baseRef": "home.home-hero",
          "role": "slot",
          "slot": "home-hero",
          "required": false,
          "hint": "home-hero 插槽",
          "order": 1
        },
        {
          "baseRef": "home.home-marketing",
          "role": "slot",
          "slot": "home-marketing",
          "required": false,
          "hint": "home-marketing 插槽",
          "order": 2
        },
        {
          "baseRef": "home.home__identity.goMine",
          "role": "action",
          "action": "home.goMine",
          "required": false,
          "hint": "home__identity",
          "order": 3
        },
        {
          "baseRef": "home.state-view",
          "role": "component",
          "component": "state-view",
          "required": false,
          "hint": "state-view",
          "order": 4
        },
        {
          "baseRef": "home.error-banner",
          "role": "component",
          "component": "error-banner",
          "required": false,
          "hint": "error-banner",
          "order": 5
        },
        {
          "baseRef": "home.onRetry.onRetry",
          "role": "action",
          "action": "home.onRetry",
          "required": false,
          "hint": "onRetry",
          "order": 6
        },
        {
          "baseRef": "home.ghost-button.onRetry",
          "role": "action",
          "action": "home.onRetry",
          "required": false,
          "hint": "重新加载",
          "order": 7
        },
        {
          "baseRef": "home.store-header",
          "role": "component",
          "component": "store-header",
          "required": false,
          "hint": "store-header",
          "order": 8
        },
        {
          "baseRef": "home.fulfillment-switch",
          "role": "component",
          "component": "fulfillment-switch",
          "required": false,
          "hint": "fulfillment-switch",
          "order": 9
        },
        {
          "baseRef": "home.onModeChange.onModeChange",
          "role": "action",
          "action": "home.onModeChange",
          "required": false,
          "hint": "bind:change=\"onModeChange\"",
          "order": 10
        },
        {
          "baseRef": "home.home__tables-retry.onRetryTables",
          "role": "action",
          "action": "home.onRetryTables",
          "required": false,
          "hint": "重试",
          "order": 11
        },
        {
          "baseRef": "home.onPickTable.onPickTable",
          "role": "action",
          "action": "home.onPickTable",
          "required": false,
          "hint": "bind:tap=\"onPickTable\"",
          "order": 12
        },
        {
          "baseRef": "home.primary-button.goMenu",
          "role": "action",
          "action": "home.goMenu",
          "required": true,
          "hint": "primary-button",
          "order": 13
        },
        {
          "baseRef": "home.home__notice.goOrders",
          "role": "action",
          "action": "home.goOrders",
          "required": false,
          "hint": "0}}\" class=\"home__notice\" bind:tap=\"goOrders\">",
          "condition": "{{pendingPaymentCount > 0}}",
          "order": 14
        },
        {
          "baseRef": "home.section-extra.goOrders",
          "role": "action",
          "action": "home.goOrders",
          "required": false,
          "hint": "全部订单 ›",
          "order": 15
        },
        {
          "baseRef": "home.onOpenOrder.onOpenOrder",
          "role": "action",
          "action": "home.onOpenOrder",
          "required": false,
          "hint": "onOpenOrder",
          "order": 16
        },
        {
          "baseRef": "home.order-card",
          "role": "component",
          "component": "order-card",
          "required": false,
          "hint": "order-card",
          "order": 17
        },
        {
          "baseRef": "home.home__merchant.goMerchant",
          "role": "action",
          "action": "home.goMerchant",
          "required": false,
          "hint": "home__merchant",
          "condition": "{{merchantStoreId}}",
          "order": 18
        }
      ],
      "visualRules": [
        "sections 按 Base 真实源码顺序排列，不要求候选照抄旧顺序",
        "defaultTheme 来自 Base theme.generated.wxss 的实际 CSS 变量值"
      ],
      "defaultTheme": {
        "--store-page-background": "#F7F3EC",
        "--store-primary-color": "#B34A0F",
        "--store-accent-color": "#9C2E12",
        "--store-text-color": "#232323",
        "--store-tab-bar-background": "#FFFDF9",
        "--store-tab-bar-color": "#8A8178",
        "--store-tab-bar-selected-color": "#B34A0F",
        "--color-bg": "var(--store-page-background)",
        "--color-surface": "#FFFDF9",
        "--color-text": "var(--store-text-color)",
        "--color-muted": "#8A8178",
        "--color-primary": "var(--store-primary-color)",
        "--color-primary-soft": "#FDE9D8",
        "--color-accent": "var(--store-accent-color)",
        "--color-success": "#2F7D4F",
        "--color-danger": "#B23A2F",
        "--color-border": "#E6DED2"
      }
    },
    "menu": {
      "archetype": "Base WXML/Catalog 同源页面骨架",
      "sections": [
        {
          "baseRef": "menu.menu-aside",
          "role": "slot",
          "slot": "menu-aside",
          "required": false,
          "hint": "menu-aside 插槽",
          "order": 1
        },
        {
          "baseRef": "menu.menu-hero",
          "role": "slot",
          "slot": "menu-hero",
          "required": false,
          "hint": "menu-hero 插槽",
          "order": 2
        },
        {
          "baseRef": "menu.store-header",
          "role": "component",
          "component": "store-header",
          "required": false,
          "hint": "store-header",
          "order": 3
        },
        {
          "baseRef": "menu.fulfillment-switch",
          "role": "component",
          "component": "fulfillment-switch",
          "required": false,
          "hint": "fulfillment-switch",
          "order": 4
        },
        {
          "baseRef": "menu.onModeChange.onModeChange",
          "role": "action",
          "action": "menu.onModeChange",
          "required": false,
          "hint": "bind:change=\"onModeChange\"",
          "order": 5
        },
        {
          "baseRef": "menu.menu__tables-retry.onRetryTables",
          "role": "action",
          "action": "menu.onRetryTables",
          "required": false,
          "hint": "重试",
          "order": 6
        },
        {
          "baseRef": "menu.onPickTable.onPickTable",
          "role": "action",
          "action": "menu.onPickTable",
          "required": false,
          "hint": "bind:tap=\"onPickTable\"",
          "order": 7
        },
        {
          "baseRef": "menu.state-view",
          "role": "component",
          "component": "state-view",
          "required": false,
          "hint": "state-view",
          "order": 8
        },
        {
          "baseRef": "menu.error-banner",
          "role": "component",
          "component": "error-banner",
          "required": false,
          "hint": "error-banner",
          "order": 9
        },
        {
          "baseRef": "menu.onRetry.onRetry",
          "role": "action",
          "action": "menu.onRetry",
          "required": false,
          "hint": "onRetry",
          "order": 10
        },
        {
          "baseRef": "menu.ghost-button.onRetry",
          "role": "action",
          "action": "menu.onRetry",
          "required": false,
          "hint": "重新加载",
          "order": 11
        },
        {
          "baseRef": "menu.category-nav",
          "role": "component",
          "component": "category-nav",
          "required": false,
          "hint": "category-nav",
          "order": 12
        },
        {
          "baseRef": "menu.menu__nav-host.onSelectCategory",
          "role": "action",
          "action": "menu.onSelectCategory",
          "required": false,
          "hint": "menu__nav-host",
          "order": 13
        },
        {
          "baseRef": "menu.product-card",
          "role": "component",
          "component": "product-card",
          "required": false,
          "hint": "product-card",
          "order": 14
        },
        {
          "baseRef": "menu.onProductAdd.onProductAdd",
          "role": "action",
          "action": "menu.onProductAdd",
          "required": false,
          "hint": "bind:add=\"onProductAdd\"",
          "order": 15
        },
        {
          "baseRef": "menu.onProductRemove.onProductRemove",
          "role": "action",
          "action": "menu.onProductRemove",
          "required": false,
          "hint": "bind:remove=\"onProductRemove\"",
          "order": 16
        },
        {
          "baseRef": "menu.onOpenDetail.onOpenDetail",
          "role": "action",
          "action": "menu.onOpenDetail",
          "required": false,
          "hint": "bind:openDetail=\"onOpenDetail\"",
          "order": 17
        },
        {
          "baseRef": "menu.cart-bar",
          "role": "component",
          "component": "cart-bar",
          "required": false,
          "hint": "cart-bar",
          "order": 18
        },
        {
          "baseRef": "menu.onExpandCart.onExpandCart",
          "role": "action",
          "action": "menu.onExpandCart",
          "required": false,
          "hint": "bind:expand=\"onExpandCart\"",
          "order": 19
        },
        {
          "baseRef": "menu.onCheckout.onCheckout",
          "role": "action",
          "action": "menu.onCheckout",
          "required": true,
          "hint": "bind:checkout=\"onCheckout\"",
          "order": 20
        },
        {
          "baseRef": "menu.cart-panel",
          "role": "component",
          "component": "cart-panel",
          "required": false,
          "hint": "cart-panel",
          "order": 21
        },
        {
          "baseRef": "menu.onPanelClose.onPanelClose",
          "role": "action",
          "action": "menu.onPanelClose",
          "required": false,
          "hint": "bind:close=\"onPanelClose\"",
          "order": 22
        },
        {
          "baseRef": "menu.onPanelAdd.onPanelAdd",
          "role": "action",
          "action": "menu.onPanelAdd",
          "required": false,
          "hint": "bind:add=\"onPanelAdd\"",
          "order": 23
        },
        {
          "baseRef": "menu.onPanelRemove.onPanelRemove",
          "role": "action",
          "action": "menu.onPanelRemove",
          "required": false,
          "hint": "bind:remove=\"onPanelRemove\"",
          "order": 24
        },
        {
          "baseRef": "menu.product-detail",
          "role": "component",
          "component": "product-detail",
          "required": false,
          "hint": "product-detail",
          "order": 25
        },
        {
          "baseRef": "menu.onDetailClose.onDetailClose",
          "role": "action",
          "action": "menu.onDetailClose",
          "required": false,
          "hint": "bind:close=\"onDetailClose\"",
          "order": 26
        },
        {
          "baseRef": "menu.onDetailAdd.onDetailAdd",
          "role": "action",
          "action": "menu.onDetailAdd",
          "required": false,
          "hint": "bind:add=\"onDetailAdd\"",
          "order": 27
        },
        {
          "baseRef": "menu.onDetailRemove.onDetailRemove",
          "role": "action",
          "action": "menu.onDetailRemove",
          "required": false,
          "hint": "bind:remove=\"onDetailRemove\"",
          "order": 28
        }
      ],
      "visualRules": [
        "sections 按 Base 真实源码顺序排列，不要求候选照抄旧顺序",
        "defaultTheme 来自 Base theme.generated.wxss 的实际 CSS 变量值"
      ],
      "defaultTheme": {
        "--store-page-background": "#F7F3EC",
        "--store-primary-color": "#B34A0F",
        "--store-accent-color": "#9C2E12",
        "--store-text-color": "#232323",
        "--store-tab-bar-background": "#FFFDF9",
        "--store-tab-bar-color": "#8A8178",
        "--store-tab-bar-selected-color": "#B34A0F",
        "--color-bg": "var(--store-page-background)",
        "--color-surface": "#FFFDF9",
        "--color-text": "var(--store-text-color)",
        "--color-muted": "#8A8178",
        "--color-primary": "var(--store-primary-color)",
        "--color-primary-soft": "#FDE9D8",
        "--color-accent": "var(--store-accent-color)",
        "--color-success": "#2F7D4F",
        "--color-danger": "#B23A2F",
        "--color-border": "#E6DED2"
      }
    }
  }
} as const;

export default FRONTEND_CAPABILITIES_SNAPSHOT;
