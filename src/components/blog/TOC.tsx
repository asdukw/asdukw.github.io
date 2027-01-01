import { useEffect, useState } from "react";
import { useLang } from "@/i18n/LanguageContext";
import type { TocItem } from "@/lib/posts";

// 粘性顶栏高 56px，正文标题 scroll-margin-top 为 80px；略留余量让点击跳转落位和
// 正常阅读滚动都能稳定命中当前章节。
const ACTIVE_OFFSET = 120;

export function TOC({ toc }: { toc: TocItem[] }) {
	const { t } = useLang();
	const [activeId, setActiveId] = useState<string>(toc[0]?.id ?? "");

	useEffect(() => {
		if (!toc.length) return;

		let frame = 0;

		const update = () => {
			frame = 0;
			let current = toc[0]?.id ?? "";
			for (const item of toc) {
				const el = document.getElementById(item.id);
				if (!el) continue;
				if (el.getBoundingClientRect().top <= ACTIVE_OFFSET) {
					current = item.id;
				} else {
					break;
				}
			}
			setActiveId(current);
		};

		const onScroll = () => {
			if (frame) return;
			frame = window.requestAnimationFrame(update);
		};

		update();
		window.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("resize", onScroll, { passive: true });

		return () => {
			window.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", onScroll);
			if (frame) window.cancelAnimationFrame(frame);
		};
	}, [toc]);

	if (!toc.length) return null;

	const scrollTo = (id: string) => {
		document
			.getElementById(id)
			?.scrollIntoView({ behavior: "smooth", block: "start" });
		setActiveId(id);
	};

	return (
		<nav
			aria-label={t.post.contents}
			className="max-h-[calc(100vh-6rem)] overflow-y-auto border-r border-border/60 pr-4 pb-8 text-[13px] leading-snug"
		>
			<div className="mb-2.5 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
				{t.post.contents}
			</div>
			<ul className="space-y-0.5">
				{toc.map((item) => (
					<li key={item.id}>
						<button
							type="button"
							onClick={() => scrollTo(item.id)}
							className={`w-full rounded-md py-1 pr-2 text-left transition-colors ${
								item.id === activeId
									? "bg-brand-muted font-medium text-brand"
									: "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
							}`}
							style={{
								paddingLeft: `${0.5 + Math.max(0, item.level - 2) * 0.75}rem`,
							}}
						>
							{item.text}
						</button>
					</li>
				))}
			</ul>
		</nav>
	);
}
