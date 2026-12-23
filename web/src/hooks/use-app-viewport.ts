import { useEffect } from "react";

/**
 * 把应用外壳锁定到 visualViewport 可见区域。
 *
 * Android Chrome / Edge 默认在软键盘弹出时只缩小 visualViewport，布局视口与
 * 100dvh 不变，底部输入框会被键盘遮住；部分国产浏览器虽然会缩小布局视口，
 * 但 dvh 与实际可见区域不一致，输入框和键盘之间会出现空隙。
 * 这里直接以 visualViewport 的 height / offsetTop 驱动 --app-height / --app-top，
 * 让外壳始终贴合键盘上沿。
 */
export function useAppViewport() {
  useEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;

    const apply = () => {
      // 双指缩放时不强行改布局尺寸，避免页面缩放被重置
      if (viewport && viewport.scale > 1.01) return;
      const height = viewport ? viewport.height : window.innerHeight;
      const top = viewport ? viewport.offsetTop : 0;
      root.style.setProperty("--app-height", `${height}px`);
      root.style.setProperty("--app-top", `${Math.max(0, top)}px`);
    };

    // 直接同步写入两个 CSS 变量，不读取布局，开销极小；软键盘动画期间
    // 也能逐帧跟上，避免 rAF 在后台/省电模式下被节流导致输入框滞后或被遮挡
    apply();
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", apply);
    viewport?.addEventListener("resize", apply);
    viewport?.addEventListener("scroll", apply);

    return () => {
      window.removeEventListener("resize", apply);
      window.removeEventListener("orientationchange", apply);
      viewport?.removeEventListener("resize", apply);
      viewport?.removeEventListener("scroll", apply);
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-top");
    };
  }, []);
}
