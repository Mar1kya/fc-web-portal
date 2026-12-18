import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getLocale, getTranslations } from "next-intl/server";
import { getTranslation } from "@/lib/utils/get-translation";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { CalendarIcon, Newspaper, ArrowLeft } from "lucide-react";
import { Link } from "@/i18n/navigation";
import NewsCard from "../_components/news-card";
import H1 from "@/components/ui/heading";
import NewsCoverImage from "./_components/news-cover-image";
import { getUserTimeZone } from "@/lib/utils/get-user-timezone";
import { sanitizeRichText } from "@/lib/utils/sanitize-rich-text";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
    const { slug } = await params;
    const locale = await getLocale();
    const post = await prisma.post.findUnique({
        where: { slug, isPublished: true, deletedAt: null },
        include: {
            translations: true,
            media: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1 },
        }
    });

    if (!post) return {};

    const translation = getTranslation(post, locale);
    const title = translation?.title || "Новина";
    const description = translation?.description || "";
    const imageUrl = post.media && post.media.length > 0
        ? post.media[0].url
        : "/images/news.jpg";

    return {
        title: title,
        description: description,
        openGraph: {
            title: title,
            description: description,
            images: [
                {
                    url: imageUrl,
                    width: 1200,
                    height: 630,
                    alt: title,
                }
            ],
            type: "article",
            publishedTime: post.publishedAt.toISOString(),
        },
    };
}

export default async function SingleNewsPage({ params }: { params: Promise<{ slug: string }> }) {
    const { slug } = await params;
    const locale = await getLocale();
    const timeZone = await getUserTimeZone();
    const t = await getTranslations("SingleNewsPage");
    const tEnums = await getTranslations("Enums");

    const post = await prisma.post.findUnique({
        where: { slug, isPublished: true, deletedAt: null },
        include: {
            translations: true,
            media: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        }
    });

    if (!post) {
        notFound();
    }

    const translatedPost = getTranslation(post, locale);
    if (!translatedPost) notFound();
    const cleanContent = sanitizeRichText(translatedPost.content);

    const otherNews = await prisma.post.findMany({
        where: {
            teamContext: post.teamContext,
            deletedAt: null,
            isPublished: true,
            slug: { not: slug }
        },
        orderBy: { publishedAt: 'desc' },
        take: 3,
        include: {
            translations: true,
            media: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1 },
        }
    });

    const formattedDate = new Intl.DateTimeFormat(locale, {
        day: "2-digit",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone
    }).format(post.publishedAt);

    return (
        <article className="w-full">
            <Link
                href="/news"
                className="inline-flex items-center text-sm font-medium text-muted-foreground hover:text-primary mb-6 transition-colors"
            >
                <ArrowLeft className="w-4 h-4 mr-2" />
                {t("backToNews")}
            </Link>
            <header className="mb-8">
                <div className="flex flex-wrap gap-2 mb-4">
                    <Link href={`/news?type=${post.type}`}>
                        <Badge
                            variant="default"
                            className="bg-primary text-primary-foreground hover:bg-primary/80 cursor-pointer transition-colors"
                        >
                            {tEnums(`PostType.${post.type}`)}
                        </Badge>
                    </Link>
                    <Link href={`/news?team=${post.teamContext}`}>
                        <Badge
                            variant="secondary"
                            className="hover:bg-secondary/80 cursor-pointer transition-colors"
                        >
                            {tEnums(`TeamContext.${post.teamContext}`)}
                        </Badge>
                    </Link>
                </div>
                <H1 className="text-3xl md:text-4xl font-extrabold tracking-tight mb-4 text-foreground leading-tight">
                    {translatedPost.title}
                </H1>
                <div className="flex items-center text-sm text-muted-foreground">
                    <CalendarIcon className="w-4 h-4 mr-2" />
                    <time dateTime={post.publishedAt.toISOString()}>
                        {formattedDate}
                    </time>
                </div>
            </header>
            <div className="relative w-full aspect-video mb-8 rounded-xl overflow-hidden bg-muted flex items-center justify-center border border-border/50">
                {post.media?.[0]?.url ? (
                    <NewsCoverImage
                        src={post.media[0].url}
                        alt={translatedPost.title}
                    />
                ) : (
                    <div className="flex flex-col items-center gap-2 text-muted-foreground/50 h-full justify-center">
                        <Newspaper className="w-20 h-20 md:w-32 md:h-32" strokeWidth={1} />
                    </div>
                )}
            </div>
            <div
                className="prose prose-stone dark:prose-invert max-w-none mb-12 text-foreground/90 leading-relaxed text-base md:text-lg"
                dangerouslySetInnerHTML={{ __html: cleanContent }}
            />
            <Separator className="my-10 opacity-50" />
            <section className="pb-8">
                <h2 className="text-2xl font-bold mb-6 tracking-tight text-foreground">
                    {t("otherNews")}
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                    {otherNews.map((otherPost) => (
                        <NewsCard
                            key={otherPost.id}
                            post={{
                                slug: otherPost.slug,
                                type: otherPost.type,
                                teamContext: otherPost.teamContext,
                                publishedAt: otherPost.publishedAt,
                                translations: otherPost.translations.map(tr => ({
                                    language: tr.language,
                                    title: tr.title,
                                })),
                                media: otherPost.media.map(m => ({
                                    url: m.url,
                                })),
                            }}
                            locale={locale}
                        />
                    ))}
                </div>
            </section>
        </article>
    );
}