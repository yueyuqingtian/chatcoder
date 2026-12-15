import { useId, type ReactNode } from "react";
import { AppLogo } from "../AppLogo";
import { IconGlyph, type GlyphKey } from "../icons";
import { Button, Tooltip } from "../ui";
import type { Agent, Member } from "./model";

export const icon = (glyph: GlyphKey, size = 16) => <IconGlyph glyph={glyph} name={glyph} size={size} />;

export function action(label: string, graphic: ReactNode, onClick: () => void, disabled = false) {
  return (
    <Tooltip content={label}>
      <Button
        type="button"
        size="sm"
        iconOnly
        icon={graphic}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
      />
    </Tooltip>
  );
}

export function Avatar({ agent, size = 28 }: { agent: Agent; size?: number }) {
  const id = useId().replace(/:/g, "");
  if (agent === "chatcoder") return <AppLogo size={size} />;
  return (
    <svg aria-hidden viewBox="0 0 40 40" width={size} height={size} fill="none">
      {agent === "codex" ? (
        <>
          <defs>
            <linearGradient id={id} x1=".3" y1="0" x2=".55" y2="1">
              <stop stopColor="#a8e8ff" />
              <stop offset=".46" stopColor="#498cfa" />
              <stop offset="1" stopColor="#1545af" />
            </linearGradient>
          </defs>
          <rect width="40" height="40" rx="12" fill={"url(#" + id + ")"} />
          <path d="M13 30a8.8 8.8 0 0 1-2.2-17.1 10.4 10.4 0 0 1 19.7 2.7A7.5 7.5 0 0 1 28 30Z" fill="#fff" />
          <path
            d="m13.5 16.5 4 4-4 4m7.5-.2h5.5"
            stroke="#2463cc"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <rect x=".5" y=".5" width="39" height="39" rx="12" fill="white" stroke="var(--border)" />
          <defs>
            <linearGradient id={id}>
              <stop stopColor="#2588ff" />
              <stop offset=".27" stopColor="#455aff" />
              <stop offset=".53" stopColor="#af48fa" />
              <stop offset=".8" stopColor="#fe4360" />
              <stop offset="1" stopColor="#ffad22" />
            </linearGradient>
          </defs>
          <path
            d="M5 30C13 29 13 11 20 10C27 11 27 29 35 30"
            stroke={"url(#" + id + ")"}
            strokeWidth="5"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}

/** 多成员叠层小头像：在侧栏列表、顶栏和历史卡片里一眼看出参与软件组合。 */
export function AvatarStack({ members, size = 16 }: { members: Pick<Member, "agent">[]; size?: number }) {
  return (
    <span className="co-avatar-stack" aria-hidden>
      {members.map((m) => (
        <span className="co-avatar-stack-item" key={m.agent}>
          <Avatar agent={m.agent} size={size} />
        </span>
      ))}
    </span>
  );
}
