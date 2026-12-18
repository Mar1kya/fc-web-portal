import { createUploadthing, type FileRouter } from "uploadthing/next";
import { UploadThingError } from "uploadthing/server";
import { getVerifiedAdmin, getVerifiedUser } from "@/lib/dal";
import { checkRateLimit } from "@/lib/rate-limit";
import { PROFILE_UPLOAD_LIMIT, PROFILE_UPLOAD_WINDOW_MS } from "@/lib/constants";

const f = createUploadthing();


const handleAuthAdmin = async () => {
  const admin = await getVerifiedAdmin();
  if (!admin) {
    throw new UploadThingError("Forbidden: Admins only");
  }
  return { userId: admin.id };
};

export const ourFileRouter = {
  profileImage: f({ image: { maxFileSize: "4MB", maxFileCount: 1 } })
    .middleware(async () => {
      const user = await getVerifiedUser();
      if (!user) throw new UploadThingError("Unauthorized");

      const limit = await checkRateLimit(
        `upload:profile:${user.id}`,
        PROFILE_UPLOAD_LIMIT,
        PROFILE_UPLOAD_WINDOW_MS,
      );
      if (!limit.allowed) {
        throw new UploadThingError("Too many upload requests");
      }

      return { userId: user.id };
    })
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  productImage: f({ image: { maxFileSize: "8MB", maxFileCount: 5 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  postImage: f({ image: { maxFileSize: "8MB", maxFileCount: 4 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  galleryImages: f({ image: { maxFileSize: "8MB", maxFileCount: 50 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  teamMemberImage: f({ image: { maxFileSize: "4MB", maxFileCount: 10 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  teamLogo: f({ image: { maxFileSize: "2MB", maxFileCount: 1 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  documentFile: f({ pdf: { maxFileSize: "16MB", maxFileCount: 1 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),

  videoFile: f({ video: { maxFileSize: "64MB", maxFileCount: 1 } })
    .middleware(handleAuthAdmin)
    .onUploadComplete(async ({ metadata, file }) => {
      return { uploadedBy: metadata.userId, url: file.url };
    }),
} satisfies FileRouter;

export type OurFileRouter = typeof ourFileRouter;
