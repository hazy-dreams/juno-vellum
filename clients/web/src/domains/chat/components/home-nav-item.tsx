import { House } from "lucide-react";

import {
  SIDEBAR_CHIP_CLASSES,
  SIDEBAR_MOBILE_GLYPH_CLASSES,
  SIDEBAR_PILL_GAP_CLASSES,
} from "@/components/sidebar-nav-geometry";
import { useTranslation } from "@/i18n";
import { cn, PanelItem, SideMenu } from "@vellumai/design-library";

interface HomeNavItemProps {
  active: boolean;
  collapsed: boolean;
  onSelect?: () => void;
}

/** Opens the assistant's overview page. Drawn like the pinned apps under it. */
export function HomeNavItem({ active, collapsed, onSelect }: HomeNavItemProps) {
  const { t } = useTranslation("chat");
  const label = t("sideMenuBuiltInNav.home");

  if (collapsed) {
    return (
      <SideMenu.Item
        icon={House}
        label={label}
        shape="tile"
        showCollapsedTooltip
        active={active}
        onSelect={onSelect}
        className="text-[color:var(--content-default)]"
        data-tour-id="home"
      />
    );
  }

  return (
    <PanelItem
      shape="pill"
      leadingSlot={
        <span
          aria-hidden
          className={cn(
            "inline-flex shrink-0 items-center justify-center",
            SIDEBAR_CHIP_CLASSES,
          )}
        >
          <House
            size={14}
            className={cn(
              SIDEBAR_MOBILE_GLYPH_CLASSES,
              "shrink-0 text-[color:var(--content-tertiary)]",
              "[@media(hover:hover)]:group-hover:text-[color:var(--content-secondary)]",
              "group-aria-[current=page]:text-[var(--content-default)]",
            )}
          />
        </span>
      }
      label={label}
      active={active}
      onSelect={onSelect}
      className={cn("max-md:w-full", SIDEBAR_PILL_GAP_CLASSES)}
      data-tour-id="home"
    />
  );
}
