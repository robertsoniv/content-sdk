# Sitecore Content SDK for React

## Asynchronous renderings in Pages

Call `useEditorChromes([status, itemId])` in a client component to request editor
rediscovery after mount and after a dependency changes. Import it from
`@sitecore-content-sdk/react` or `@sitecore-content-sdk/nextjs`. Use a fixed-length
list of stable values, not a new object on every render. Requests share one animation
frame and do nothing outside Pages. Keep a visible, stable rendering root in editing
mode even while loading or when no data is available.

`ProductProvider`, `useProducts`, `useInfiniteProducts` and `useCart` already request
rediscovery when their data or loading status changes.

This module is provided as a part of Sitecore Content SDK. It contains React components and integration for Sitecore Content SDK.

<!---
@TODO: Update link with appropriate page when avaiable
-->

[Documentation](https://doc.sitecore.com/xmc/en/developers/content-sdk/creating-a-content-sdk-app.html)

[API reference documentation](/ref-docs/react/)
