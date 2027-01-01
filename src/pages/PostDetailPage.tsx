import { useMemo } from "react";
import { Link, useParams } from "react-router";
import { ArrowLeft, ArrowRight, Clock } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PostContent } from "@/components/blog/PostContent";
import { TOC } from "@/components/blog/TOC";
import { MobileToc } from "@/components/blog/MobileToc";
import { AuthorCard } from "@/components/blog/AuthorCard";
import { RelatedPosts } from "@/components/blog/RelatedPosts";
import { CommentsSection } from "@/components/blog/CommentsSection";
import { useLang, useLangPath } from "@/i18n/LanguageContext";
import { getPost, getPostTranslations, getPosts, type Post } from "@/lib/posts";
import { formatDate } from "@/lib/format";
import { usePageTitle } from "@/hooks/usePageTitle";

function PrevNext({ post, posts }: { post: Post; posts: Post[] }) {
	const { t } = useLang();
	const p = useLangPath();
	const index = posts.findIndex((p) => p.id === post.id);
	const prev = posts[index - 1];
	const next = posts[index + 1];

	return (
		<div className="mt-10 grid gap-3 sm:grid-cols-2">
			{prev ? (
				<Link
					to={p(`/post/${prev.id}`)}
					className="group rounded-lg border border-border/60 p-4 transition-colors hover:border-border"
				>
					<div className="flex items-center gap-1 text-xs text-muted-foreground">
						<ArrowLeft className="h-3 w-3" />
						{t.post.previous}
					</div>
					<div className="mt-1 line-clamp-1 text-sm font-medium transition-colors group-hover:text-brand">
						{prev.title}
					</div>
				</Link>
			) : (
				<div aria-hidden />
			)}
			{next ? (
				<Link
					to={p(`/post/${next.id}`)}
					className="group rounded-lg border border-border/60 p-4 text-right transition-colors hover:border-border"
				>
					<div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
						{t.post.next}
						<ArrowRight className="h-3 w-3" />
					</div>
					<div className="mt-1 line-clamp-1 text-sm font-medium transition-colors group-hover:text-brand">
						{next.title}
					</div>
				</Link>
			) : (
				<div aria-hidden />
			)}
		</div>
	);
}

export function PostDetailPage() {
	const { id } = useParams();
	const { lang, t, setLang } = useLang();
	const p = useLangPath();
	const posts = useMemo(() => getPosts(lang), [lang]);
	const postId = Number(id);
	const post = Number.isSafeInteger(postId) ? getPost(postId, lang) : undefined;
	usePageTitle(post?.title);

	if (!post) {
		return (
			<div className="py-20 text-center">
				<p className="text-2xl font-semibold">404</p>
				<p className="mt-2 text-sm text-muted-foreground">{t.list.empty}</p>
				<Button asChild variant="outline" size="sm" className="mt-6">
					<Link to={p("/")}>{t.nav.home}</Link>
				</Button>
			</div>
		);
	}

	// 按正文语言比较：界面语言是 en 但回退到中文原文时，不应再提示“还有另一
	// 个语言版本”。
	const other = getPostTranslations(post.id).find(
		(item) => item.lang !== post.lang,
	);

	const hasToc = post.toc.length > 0;

	return (
		<div>
			<Link
				to={p("/post")}
				className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
			>
				<ArrowLeft className="h-4 w-4" />
				{t.post.backToCategory}
			</Link>

			<div
				className={
					hasToc
						? "mt-4 grid items-start gap-10 lg:grid-cols-[240px_minmax(0,1fr)] xl:grid-cols-[256px_minmax(0,1fr)] xl:gap-12"
						: "mx-auto mt-4 max-w-[800px]"
				}
			>
				{hasToc && (
					<aside className="hidden lg:sticky lg:top-20 lg:block">
						<TOC toc={post.toc} />
					</aside>
				)}

				<article className="min-w-0">
					<header>
						<div className="flex items-start justify-between gap-4">
							<h1 className="text-2xl font-bold leading-snug tracking-tight sm:text-3xl">
								{post.title}
							</h1>
						</div>
						<div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
							<time dateTime={post.date}>
								{t.post.publishedOn} {formatDate(post.date, lang)}
							</time>
							<span aria-hidden>·</span>
							<span className="inline-flex items-center gap-1">
								<Clock className="h-3.5 w-3.5" />
								{post.readingTime} {t.common.minRead}
							</span>
						</div>
						{post.tags.length > 0 && (
							<div className="mt-2.5 flex flex-wrap gap-1.5">
								{post.tags.map((tag) => (
									<Badge
										key={tag}
										variant="secondary"
										className="font-normal"
										asChild
									>
										<Link to={p(`/post?tag=${encodeURIComponent(tag)}`)}>
											{tag}
										</Link>
									</Badge>
								))}
							</div>
						)}
					</header>

					<Separator className="my-4 sm:my-5" />

					<MobileToc toc={post.toc} />

					<PostContent html={post.html} />

					{other && (
						<div className="mt-10 rounded-lg border border-border/60 bg-muted/40 p-4 text-sm">
							<span className="text-muted-foreground">
								{t.post.translatedAs}
							</span>{" "}
							<button
								type="button"
								onClick={() => setLang(other.lang)}
								className="font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground"
							>
								{other.title}
							</button>
						</div>
					)}

					<Separator className="my-6" />
					<AuthorCard />
					<Separator className="my-6" />
					<CommentsSection postId={post.id} />
					<Separator className="my-6" />
					<RelatedPosts post={post} />
					<PrevNext post={post} posts={posts} />
				</article>
			</div>
		</div>
	);
}
