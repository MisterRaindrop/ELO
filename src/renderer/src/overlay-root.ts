/**
 * Where a sheet drawn outside its view goes. Inside the app's layout, not on <body>: the layout
 * carries the skin's colours, so a sheet on <body> would show the system theme instead.
 */
export function overlayRoot(): HTMLElement {
  return document.querySelector<HTMLElement>(".hub-layout") ?? document.body;
}
