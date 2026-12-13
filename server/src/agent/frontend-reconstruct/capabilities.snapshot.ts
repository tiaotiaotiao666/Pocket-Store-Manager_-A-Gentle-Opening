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
  "componentLibrary": {
    "cart-bar": {
      "properties": {
        "totalCents": "Number",
        "totalQuantity": "Number",
        "submitting": "Boolean"
      },
      "props": [
        "submitting",
        "totalCents",
        "totalQuantity"
      ],
      "events": [
        "checkout",
        "expand"
      ],
      "slot": false,
      "usage": "<cart-bar total-cents=\"{{0}}\" total-quantity=\"{{0}}\" submitting=\"{{false}}\" />"
    },
    "cart-panel": {
      "properties": {
        "visible": "Boolean",
        "items": "Array",
        "totalCents": "Number",
        "totalQuantity": "Number",
        "submitting": "Boolean"
      },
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
      ],
      "slot": false,
      "usage": "<cart-panel visible=\"{{false}}\" items=\"{{items}}\" total-cents=\"{{0}}\" total-quantity=\"{{0}}\" submitting=\"{{false}}\" />"
    },
    "category-nav": {
      "properties": {
        "categories": "Array",
        "activeId": "String"
      },
      "props": [
        "activeId",
        "categories"
      ],
      "events": [
        "select"
      ],
      "slot": false,
      "usage": "<category-nav categories=\"{{categories}}\" active-id=\"{{activeId}}\" />"
    },
    "error-banner": {
      "properties": {
        "message": "String",
        "action": "String",
        "requestId": "String"
      },
      "props": [
        "action",
        "message",
        "requestId"
      ],
      "events": [
        "close",
        "retry"
      ],
      "slot": false,
      "usage": "<error-banner message=\"{{message}}\" action=\"{{action}}\" request-id=\"{{requestId}}\" />"
    },
    "fulfillment-switch": {
      "properties": {
        "value": "String",
        "dineInEnabled": "Boolean",
        "takeawayEnabled": "Boolean",
        "tableName": "String",
        "tableRequired": "Boolean",
        "tableCount": "Number",
        "tablesLoading": "Boolean"
      },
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
      ],
      "slot": false,
      "usage": "<fulfillment-switch value=\"{{value}}\" dine-in-enabled=\"{{false}}\" takeaway-enabled=\"{{false}}\" table-name=\"{{tableName}}\" table-required=\"{{false}}\" table-count=\"{{0}}\" tables-loading=\"{{false}}\" />"
    },
    "loading-block": {
      "properties": {
        "rows": "Number",
        "text": "String"
      },
      "props": [
        "rows",
        "text"
      ],
      "events": [],
      "slot": false,
      "usage": "<loading-block rows=\"{{0}}\" text=\"{{text}}\" />"
    },
    "order-card": {
      "properties": {
        "order": "Object",
        "role": "String",
        "actionable": "Boolean",
        "actingId": "String",
        "actingStatus": "String"
      },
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
      ],
      "slot": false,
      "usage": "<order-card order=\"{{order}}\" role=\"{{role}}\" actionable=\"{{false}}\" acting-id=\"{{actingId}}\" acting-status=\"{{actingStatus}}\" />"
    },
    "order-status": {
      "properties": {
        "status": "String",
        "paymentStatus": "String",
        "compact": "Boolean"
      },
      "props": [
        "compact",
        "paymentStatus",
        "status"
      ],
      "events": [],
      "slot": false,
      "usage": "<order-status status=\"{{status}}\" payment-status=\"{{paymentStatus}}\" compact=\"{{false}}\" />"
    },
    "pay-result": {
      "properties": {
        "state": "String",
        "shortId": "String",
        "totalText": "String",
        "fulfillmentText": "String",
        "title": "String",
        "description": "String",
        "primaryText": "String",
        "secondaryText": "String",
        "requestId": "String",
        "demoNotice": "String"
      },
      "props": [
        "demoNotice",
        "description",
        "fulfillmentText",
        "primaryText",
        "requestId",
        "secondaryText",
        "shortId",
        "state",
        "title",
        "totalText"
      ],
      "events": [
        "primary",
        "retry",
        "secondary"
      ],
      "slot": false,
      "usage": "<pay-result state=\"{{state}}\" short-id=\"{{shortId}}\" total-text=\"{{totalText}}\" fulfillment-text=\"{{fulfillmentText}}\" title=\"{{title}}\" description=\"{{description}}\" primary-text=\"{{primaryText}}\" secondary-text=\"{{secondaryText}}\" request-id=\"{{requestId}}\" demo-notice=\"{{demoNotice}}\" />"
    },
    "product-card": {
      "properties": {
        "product": "Object",
        "quantity": "Number",
        "disabled": "Boolean"
      },
      "props": [
        "disabled",
        "product",
        "quantity"
      ],
      "events": [
        "add",
        "openDetail",
        "remove"
      ],
      "slot": false,
      "usage": "<product-card product=\"{{product}}\" quantity=\"{{0}}\" disabled=\"{{false}}\" />"
    },
    "product-detail": {
      "properties": {
        "visible": "Boolean",
        "product": "Object",
        "quantity": "Number"
      },
      "props": [
        "product",
        "quantity",
        "visible"
      ],
      "events": [
        "add",
        "close",
        "remove"
      ],
      "slot": false,
      "usage": "<product-detail visible=\"{{false}}\" product=\"{{product}}\" quantity=\"{{0}}\" />"
    },
    "state-view": {
      "properties": {
        "state": "String",
        "title": "String",
        "description": "String",
        "actionText": "String"
      },
      "props": [
        "actionText",
        "description",
        "state",
        "title"
      ],
      "events": [
        "retry"
      ],
      "slot": false,
      "usage": "<state-view state=\"{{state}}\" title=\"{{title}}\" description=\"{{description}}\" action-text=\"{{actionText}}\" />"
    },
    "status-timeline": {
      "properties": {
        "steps": "Array",
        "timeline": "Array",
        "status": "String"
      },
      "props": [
        "status",
        "steps",
        "timeline"
      ],
      "events": [],
      "slot": false,
      "usage": "<status-timeline steps=\"{{steps}}\" timeline=\"{{timeline}}\" status=\"{{status}}\" />"
    },
    "store-header": {
      "properties": {
        "storeName": "String",
        "tableName": "String",
        "businessHours": "String",
        "mode": "String",
        "address": "String",
        "compact": "Boolean"
      },
      "props": [
        "address",
        "businessHours",
        "compact",
        "mode",
        "storeName",
        "tableName"
      ],
      "events": [],
      "slot": false,
      "usage": "<store-header store-name=\"{{storeName}}\" table-name=\"{{tableName}}\" business-hours=\"{{businessHours}}\" mode=\"{{mode}}\" address=\"{{address}}\" compact=\"{{false}}\" />"
    }
  },
  "services": [
    {
      "module": "auth",
      "name": "currentIdentity",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "auth",
      "name": "currentUser",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "auth",
      "name": "ensureLogin",
      "kind": "function",
      "params": [
        "identityKey"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "auth",
      "name": "login",
      "kind": "function",
      "params": [
        "options"
      ],
      "httpMethod": "POST",
      "httpPath": "/auth/wechat/login",
      "returns": null
    },
    {
      "module": "auth",
      "name": "logout",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "auth",
      "name": "memberships",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "auth",
      "name": "refreshMe",
      "kind": "function",
      "params": [],
      "httpMethod": "GET",
      "httpPath": "/auth/me",
      "returns": null
    },
    {
      "module": "auth",
      "name": "switchIdentity",
      "kind": "function",
      "params": [
        "identityKey"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "merchant",
      "name": "createCategory",
      "kind": "function",
      "params": [
        "storeId",
        "payload"
      ],
      "httpMethod": "POST",
      "httpPath": "/merchant/stores/{storeId}/categories",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "createPoster",
      "kind": "function",
      "params": [
        "storeId",
        "payload"
      ],
      "httpMethod": "POST",
      "httpPath": "/merchant/stores/{storeId}/posters",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "createProduct",
      "kind": "function",
      "params": [
        "storeId",
        "payload"
      ],
      "httpMethod": "POST",
      "httpPath": "/merchant/stores/{storeId}/products",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "deletePoster",
      "kind": "function",
      "params": [
        "posterId"
      ],
      "httpMethod": "DELETE",
      "httpPath": "/merchant/posters/{posterId}",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "listOrders",
      "kind": "function",
      "params": [
        "storeId",
        "query"
      ],
      "httpMethod": "GET",
      "httpPath": "/merchant/stores/{storeId}/orders",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "listPosters",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/merchant/stores/{storeId}/posters",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "listProducts",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/merchant/stores/{storeId}/products",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "reorderPosters",
      "kind": "function",
      "params": [
        "storeId",
        "ids"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/stores/{storeId}/posters/reorder",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updateAvailability",
      "kind": "function",
      "params": [
        "productId",
        "available"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/products/{productId}/availability",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updateCategory",
      "kind": "function",
      "params": [
        "categoryId",
        "payload"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/categories/{categoryId}",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updateOrderStatus",
      "kind": "function",
      "params": [
        "orderId",
        "payload"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/orders/{orderId}/status",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updatePoster",
      "kind": "function",
      "params": [
        "posterId",
        "payload"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/posters/{posterId}",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updateProduct",
      "kind": "function",
      "params": [
        "productId",
        "payload"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/products/{productId}",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "updateProductPrice",
      "kind": "function",
      "params": [
        "productId",
        "payload"
      ],
      "httpMethod": "PATCH",
      "httpPath": "/merchant/products/{productId}/price",
      "returns": null
    },
    {
      "module": "merchant",
      "name": "uploadImage",
      "kind": "function",
      "params": [
        "storeId",
        "filePath"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "order",
      "name": "cancelOrder",
      "kind": "function",
      "params": [
        "orderId",
        "reason"
      ],
      "httpMethod": "POST",
      "httpPath": "/orders/{orderId}/cancel",
      "returns": null
    },
    {
      "module": "order",
      "name": "createOrder",
      "kind": "function",
      "params": [
        "payload",
        "idempotencyKey"
      ],
      "httpMethod": "POST",
      "httpPath": "/orders",
      "returns": null
    },
    {
      "module": "order",
      "name": "demoPayment",
      "kind": "function",
      "params": [
        "orderId"
      ],
      "httpMethod": "POST",
      "httpPath": "/orders/{orderId}/demo-payment",
      "returns": null
    },
    {
      "module": "order",
      "name": "getOrder",
      "kind": "function",
      "params": [
        "orderId"
      ],
      "httpMethod": "GET",
      "httpPath": "/orders/{orderId}",
      "returns": null
    },
    {
      "module": "order",
      "name": "listOrders",
      "kind": "function",
      "params": [
        "query"
      ],
      "httpMethod": "GET",
      "httpPath": "/orders",
      "returns": null
    },
    {
      "module": "platform",
      "name": "chooseImage",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "hasWx",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "loginWithWechatCode",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "memoryStorage",
      "kind": "value",
      "params": null,
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "modal",
      "kind": "function",
      "params": [
        "options"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "sendRequest",
      "kind": "function",
      "params": [
        "options",
        "callback"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "storage",
      "kind": "value",
      "params": null,
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "toast",
      "kind": "function",
      "params": [
        "title",
        "icon"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "platform",
      "name": "uploadFile",
      "kind": "function",
      "params": [
        "options",
        "callback"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "buildUrl",
      "kind": "function",
      "params": [
        "baseUrl",
        "path",
        "query"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "encodeQuery",
      "kind": "function",
      "params": [
        "query"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "isSuccess",
      "kind": "function",
      "params": [
        "statusCode"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "isTimeoutMessage",
      "kind": "function",
      "params": [
        "errMsg"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "parseBody",
      "kind": "function",
      "params": [
        "body"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "shouldRetryAuth",
      "kind": "function",
      "params": [
        "statusCode",
        "code"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request-core",
      "name": "toApiError",
      "kind": "function",
      "params": [
        "statusCode",
        "body",
        "fallbackMessage"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request",
      "name": "demoRelogin",
      "kind": "function",
      "params": [],
      "httpMethod": "POST",
      "httpPath": "/auth/wechat/login",
      "returns": null
    },
    {
      "module": "request",
      "name": "rawRequest",
      "kind": "function",
      "params": [
        "options"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request",
      "name": "request",
      "kind": "function",
      "params": [
        "options"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "request",
      "name": "resetRelogin",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "clear",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "findMembership",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "getExpiresAt",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "getIdentity",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "getIdentityRevision",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "getToken",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "getUser",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "isLoggedIn",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "isMerchantOf",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "load",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "memberships",
      "kind": "function",
      "params": [],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "saveLogin",
      "kind": "function",
      "params": [
        "loginResult",
        "identity",
        "expectedIdentityRevision"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "saveUser",
      "kind": "function",
      "params": [
        "user"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "setIdentity",
      "kind": "function",
      "params": [
        "identityKey"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "session",
      "name": "STORAGE_KEY",
      "kind": "value",
      "params": null,
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    },
    {
      "module": "store",
      "name": "getCatalog",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/stores/{storeId}/catalog",
      "returns": null
    },
    {
      "module": "store",
      "name": "getPosters",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/stores/{storeId}/posters",
      "returns": null
    },
    {
      "module": "store",
      "name": "getStore",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/stores/{storeId}",
      "returns": null
    },
    {
      "module": "store",
      "name": "getTables",
      "kind": "function",
      "params": [
        "storeId"
      ],
      "httpMethod": "GET",
      "httpPath": "/stores/{storeId}/tables",
      "returns": null
    },
    {
      "module": "store",
      "name": "normalizeStore",
      "kind": "function",
      "params": [
        "store"
      ],
      "httpMethod": null,
      "httpPath": null,
      "returns": null
    }
  ],
  "domain": [
    {
      "module": "cart",
      "exports": [
        "MAX_QUANTITY",
        "MIN_QUANTITY",
        "addItem",
        "cartItems",
        "cartSummary",
        "cloneCart",
        "decreaseItem",
        "emptyCart",
        "hasItem",
        "mergeCatalogAvailability",
        "normalizeQuantity",
        "quantityOf",
        "removeItem",
        "setQuantity",
        "toOrderItems"
      ],
      "purpose": null
    },
    {
      "module": "errorText",
      "exports": [
        "ACTIONS",
        "MESSAGES",
        "NETWORK_CODE",
        "TIMEOUT_CODE",
        "describeError",
        "isAuthError",
        "isCatalogError",
        "normalizeError"
      ],
      "purpose": null
    },
    {
      "module": "idempotency",
      "exports": [
        "MAX_LENGTH",
        "MIN_LENGTH",
        "createIdempotencyKey",
        "isValidKey"
      ],
      "purpose": null
    },
    {
      "module": "money",
      "exports": [
        "CURRENCY_SYMBOL",
        "MAX_PRICE_CENTS",
        "formatAmount",
        "formatCents",
        "parseYuanToCents",
        "sumCents",
        "toSafeCents"
      ],
      "purpose": null
    },
    {
      "module": "orderStatus",
      "exports": [
        "ACTIVE_STATUSES",
        "ORDER_STATUS",
        "PAYMENT_STATUS",
        "PROGRESS_STEPS",
        "STATUS_TEXT",
        "STATUS_TONE",
        "buildProgressSteps",
        "canCustomerCancel",
        "canCustomerPay",
        "customerActions",
        "customerHint",
        "filterStatusOptions",
        "isActiveStatus",
        "isTerminalStatus",
        "merchantActions",
        "paymentText",
        "statusText",
        "statusTone"
      ],
      "purpose": null
    },
    {
      "module": "orderView",
      "exports": [
        "SHANGHAI_OFFSET_MINUTES",
        "WEEKDAYS",
        "buildTimeline",
        "formatDateTime",
        "formatFullDateTime",
        "formatRelative",
        "formatTime",
        "fulfillmentText",
        "itemSummary",
        "toMerchantOrderView",
        "toOrderItemViews",
        "toOrderListView",
        "toOrderView",
        "toShanghaiDate"
      ],
      "purpose": null
    },
    {
      "module": "payResult",
      "exports": [
        "CANCELLED",
        "DEMO_PAID",
        "buildPayResult",
        "errorPayResult",
        "loadingPayResult"
      ],
      "purpose": "支付结果视图映射（纯函数，便于 Node 测试）。"
    },
    {
      "module": "scene",
      "exports": [
        "buildShareQuery",
        "parseQueryString",
        "parseScene",
        "resolveEntry"
      ],
      "purpose": null
    },
    {
      "module": "tableOptions",
      "exports": [
        "loadTableOptions",
        "mapTables",
        "nameOfTable"
      ],
      "purpose": "桌号数据源（首页 / 菜单 / 结算三处共用）。"
    },
    {
      "module": "versionGuard",
      "exports": [
        "compareVersions"
      ],
      "purpose": "导出配置版本守卫。"
    }
  ],
  "state": [
    {
      "module": "cart-store",
      "fields": [],
      "actions": [
        "add",
        "applyCatalog",
        "clear",
        "decrease",
        "remove",
        "save",
        "setQuantity"
      ],
      "exports": [
        "add",
        "applyCatalog",
        "clear",
        "decrease",
        "load",
        "quantityOf",
        "remove",
        "save",
        "setQuantity",
        "storageKey",
        "summary",
        "toOrderItems"
      ],
      "purpose": null
    },
    {
      "module": "visit-store",
      "fields": [
        "dineInEnabled",
        "fromScene",
        "fulfillmentType",
        "storeId",
        "storeName",
        "tableId",
        "tableName",
        "takeawayEnabled"
      ],
      "actions": [
        "applyEntry",
        "applyStore",
        "clearTable",
        "reset",
        "save",
        "setFulfillment",
        "setTable"
      ],
      "exports": [
        "STORAGE_KEY",
        "applyEntry",
        "applyStore",
        "clearTable",
        "defaultVisit",
        "load",
        "reset",
        "resolveTableName",
        "save",
        "setFulfillment",
        "setTable"
      ],
      "purpose": null
    }
  ],
  "backendRoutes": [
    {
      "method": "GET",
      "path": "/api/v1/admin/artifacts",
      "controller": "admin",
      "handler": "artifacts",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/audit-logs",
      "controller": "admin",
      "handler": "auditLogs",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/jobs",
      "controller": "admin",
      "handler": "jobs",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/model-calls",
      "controller": "admin",
      "handler": "modelCalls",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/overview",
      "controller": "admin",
      "handler": "overview",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/providers",
      "controller": "admin",
      "handler": "providers",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/admin/quotas",
      "controller": "admin",
      "handler": "quotas",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/frontend-reconstruct/code-turn",
      "controller": "code-turn",
      "handler": "runCodeTurn",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/run",
      "controller": "store-setup",
      "handler": "run",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/template-candidates",
      "controller": "template-candidates",
      "handler": "recommend",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/template-revise",
      "controller": "template-revise",
      "handler": "revise",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/turn",
      "controller": "agent",
      "handler": "turn",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/agent/workspace",
      "controller": "workspace-agent",
      "handler": "run",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/auth/me",
      "controller": "auth",
      "handler": "me",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/auth/wechat/login",
      "controller": "auth",
      "handler": "login",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/demo/login",
      "controller": "cloud-export.public",
      "handler": "demoLogin",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/dev/login",
      "controller": "cloud-export.dev",
      "handler": "login",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/jobs",
      "controller": "cloud-export",
      "handler": "submit",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/jobs/:jobId",
      "controller": "cloud-export",
      "handler": "getJob",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/jobs/:jobId/artifact",
      "controller": "cloud-export",
      "handler": "downloadArtifact",
      "purpose": "产物下载：下载前再校验一次归属，产物元数据随响应头一并给出，便于客户端独立复验。"
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/jobs/:jobId/cancel",
      "controller": "cloud-export",
      "handler": "cancelJob",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/jobs/:jobId/retry",
      "controller": "cloud-export",
      "handler": "retryJob",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/jobs/:jobId/verify",
      "controller": "cloud-export",
      "handler": "verifyArtifact",
      "purpose": "独立复验：从磁盘上的最终 ZIP 重新计算摘要，返回逐项检查结果。"
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/meta",
      "controller": "cloud-export.public",
      "handler": "meta",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/projects",
      "controller": "cloud-export",
      "handler": "listProjects",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/cloud-export/projects",
      "controller": "cloud-export",
      "handler": "createProject",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/cloud-export/projects/:projectId",
      "controller": "cloud-export",
      "handler": "getProject",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/desktop/session",
      "controller": "desktop-session",
      "handler": "issue",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/generation/health",
      "controller": "generation",
      "handler": "status",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/generation/icons",
      "controller": "generation",
      "handler": "generateIcon",
      "purpose": "已下线（410）。真实调用者鉴权在前，handler 内部的 410 在后。"
    },
    {
      "method": "POST",
      "path": "/api/v1/generation/images",
      "controller": "generation",
      "handler": "generateImage",
      "purpose": "已下线（410）。真实生图请走 `POST /generation/posters`。"
    },
    {
      "method": "POST",
      "path": "/api/v1/generation/posters",
      "controller": "generation",
      "handler": "generatePoster",
      "purpose": "真实生图。要求本地会话鉴权：没有 Bearer Token 的匿名请求在这里就被挡住，"
    },
    {
      "method": "POST",
      "path": "/api/v1/generation/posters/prompt",
      "controller": "generation",
      "handler": "buildPosterPrompt",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/generation/posters/status",
      "controller": "generation",
      "handler": "posterStatus",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/generation/recommend-style",
      "controller": "generation",
      "handler": "recommendStyle",
      "purpose": "已下线（410）。"
    },
    {
      "method": "GET",
      "path": "/api/v1/health",
      "controller": "health",
      "handler": "check",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/media/stores/:storeId/images",
      "controller": "media",
      "handler": "uploadStoreImage",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/categories/:id",
      "controller": "merchant",
      "handler": "updateCategory",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/orders/:id/status",
      "controller": "merchant",
      "handler": "updateStatus",
      "purpose": null
    },
    {
      "method": "DELETE",
      "path": "/api/v1/merchant/posters/:id",
      "controller": "merchant",
      "handler": "deletePoster",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/posters/:id",
      "controller": "merchant",
      "handler": "updatePoster",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/merchant/preview-stores",
      "controller": "preview-stores",
      "handler": "ensure",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/products/:id",
      "controller": "merchant",
      "handler": "updateProduct",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/products/:id/availability",
      "controller": "merchant",
      "handler": "updateAvailability",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/products/:id/price",
      "controller": "merchant",
      "handler": "updatePrice",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/merchant/stores/:storeId/categories",
      "controller": "merchant",
      "handler": "createCategory",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/merchant/stores/:storeId/imports",
      "controller": "imports",
      "handler": "create",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/merchant/stores/:storeId/imports/:importId",
      "controller": "imports",
      "handler": "getImport",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/merchant/stores/:storeId/orders",
      "controller": "merchant",
      "handler": "listOrders",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/merchant/stores/:storeId/posters",
      "controller": "merchant",
      "handler": "listPosters",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/merchant/stores/:storeId/posters",
      "controller": "merchant",
      "handler": "createPoster",
      "purpose": null
    },
    {
      "method": "PATCH",
      "path": "/api/v1/merchant/stores/:storeId/posters/reorder",
      "controller": "merchant",
      "handler": "reorderPosters",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/merchant/stores/:storeId/products",
      "controller": "merchant",
      "handler": "listProducts",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/merchant/stores/:storeId/products",
      "controller": "merchant",
      "handler": "createProduct",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/model-proxy/chat",
      "controller": "model-proxy",
      "handler": "chat",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/orders",
      "controller": "orders",
      "handler": "list",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/orders",
      "controller": "orders",
      "handler": "create",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/orders/:id",
      "controller": "orders",
      "handler": "detail",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/orders/:id/cancel",
      "controller": "orders",
      "handler": "cancel",
      "purpose": null
    },
    {
      "method": "POST",
      "path": "/api/v1/orders/:id/demo-payment",
      "controller": "orders",
      "handler": "pay",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/readyz",
      "controller": "ready",
      "handler": "check",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/stores/:storeId",
      "controller": "stores",
      "handler": "getStore",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/stores/:storeId/catalog",
      "controller": "stores",
      "handler": "getCatalog",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/stores/:storeId/posters",
      "controller": "stores",
      "handler": "getPosters",
      "purpose": null
    },
    {
      "method": "GET",
      "path": "/api/v1/stores/:storeId/tables",
      "controller": "stores",
      "handler": "getTables",
      "purpose": null
    }
  ],
  "assets": [
    {
      "path": "assets/tabbar/home-active.png",
      "kind": "png",
      "bytes": 1553,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/home.png",
      "kind": "png",
      "bytes": 2779,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/menu-active.png",
      "kind": "png",
      "bytes": 1146,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/menu.png",
      "kind": "png",
      "bytes": 1473,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/mine-active.png",
      "kind": "png",
      "bytes": 2228,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/mine.png",
      "kind": "png",
      "bytes": 3335,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/orders-active.png",
      "kind": "png",
      "bytes": 1631,
      "usedBy": [
        "app.json"
      ]
    },
    {
      "path": "assets/tabbar/orders.png",
      "kind": "png",
      "bytes": 2221,
      "usedBy": [
        "app.json"
      ]
    }
  ],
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
