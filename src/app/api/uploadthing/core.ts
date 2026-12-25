import { createUploadthing, type FileRouter } from "uploadthing/next";
import { UploadThingError } from "uploadthing/server";
import { getVerifiedAdmin, getVerifiedUser } from "@/lib/dal";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  PROFILE_UPLOAD_LIMIT,
  PROFILE_UPLOAD_WINDOW_MS,
} from "@/lib/constants";

const f = createUploadthing();

type AllowedImageSize = "2MB" | "4MB" | "8MB";

function safeImageConfig(maxFileSize: AllowedImageSize, maxFileCount: number) {
  return {
    "image/jpeg": { maxFileSize, maxFileCount },
    "image/png": { maxFileSize, maxFileCount },
    "image/webp": { maxFileSize, maxFileCount },
  };
}

function assertTotalFileCount(
  files: readonly unknown[],
  maxTotalFiles: number,
) {
  if (files.length > maxTotalFiles) {
    throw new UploadThingError({
      code: "BAD_REQUEST",
      message: `Maximum ${maxTotalFiles} file(s) allowed per upload`,
    });
  }
}

function createAdminMiddleware(maxTotalFiles: number) {
  return async ({ files }: { files: readonly unknown[] }) => {
    const admin = await getVerifiedAdmin();
    if (!admin) {
      throw new UploadThingError({
        code: "FORBIDDEN",
        message: "Forbidden: Admins only",
      });
    }

    assertTotalFileCount(files, maxTotalFiles);
    return { userId: admin.id };
  };
}

export const ourFileRouter = {
  profileImage: f(safeImageConfig("4MB", 1))
    .middleware(async ({ files }) => {
      const user = await getVerifiedUser();
      if (!user) {
        throw new UploadThingError({
          code: "FORBIDDEN",
          message: "Unauthorized",
        });
      }

      assertTotalFileCount(files, 1);

      const limit = await checkRateLimit(
        `upload:profile:${user.id}`,
        PROFILE_UPLOAD_LIMIT,
        PROFILE_UPLOAD_WINDOW_MS,
      );
      if (!limit.allowed) {
        throw new UploadThingError({
          code: "BAD_REQUEST",
          message: "Too many upload requests",
        });
      }

      return { userId: user.id };
    })
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  productImage: f(safeImageConfig("8MB", 5))
    .middleware(createAdminMiddleware(5))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  postImage: f(safeImageConfig("8MB", 4))
    .middleware(createAdminMiddleware(4))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  galleryImages: f(safeImageConfig("8MB", 20))
    .middleware(createAdminMiddleware(20))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  teamMemberImage: f(safeImageConfig("4MB", 10))
    .middleware(createAdminMiddleware(10))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  teamLogo: f(safeImageConfig("2MB", 1))
    .middleware(createAdminMiddleware(1))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),

  documentFile: f({ pdf: { maxFileSize: "16MB", maxFileCount: 1 } })
    .middleware(createAdminMiddleware(1))
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.ufsUrl, key: file.key };
    }),
} satisfies FileRouter;

export type OurFileRouter = typeof ourFileRouter;
