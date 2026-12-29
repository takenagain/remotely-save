# Backblaze B2

## Links

https://www.backblaze.com/cloud-storage

## Steps

1. Create a Backblaze account [on this page](https://www.backblaze.com/cloud-storage). Credit card info _is not_ required. Backblaze B2 offers 10 GB of free storage.

2. Please be aware that, though B2 provides some free quota, **it may still cost you money if the usage of storage or api requests exceed a certain value!!!** Especially pay attention to the api requests!!!

3. Create a **bucket**, you can leave the default settings, or you can enable the encryption (which is different from what you can set in Remotely Save):

   ![](./s3_backblaze_b2-1-bucket.png)
   ![](./s3_backblaze_b2-2-create_bucket.png)

4. Copy `Endpoint`, eg. `s3.us-east-005.backblazeb2.com` — it'll be used later.

5. Copy `bucketname` near the 🪣 icon (the "bucket icon") — it'll be used later.

   ![](./s3_backblaze_b2-3-copy.png)

6. Go to **Application Keys**:

   ![](./s3_backblaze_b2-4-app_keys.png)

7. **Add a new key**:

   ![](./s3_backblaze_b2-5-add_new_app_keys.png)
   ![](./s3_backblaze_b2-6-app_keys_copy.png)

8. Save `keyID` and `applicationKey` — they will be used later.

9. Go to Remotely Save settings in Obsidian. In the **S3 connection** section:

   - Set **Endpoint** to the `Endpoint` from Backblaze (see 4. above).
   - **Region** is filled in from the endpoint, for example `us-east-005`. It is the part between `s3.` and `.backblazeb2.com`.
   - Set **Bucket name** to the `bucketname` from Backblaze (see 5. above).
   - Click **Add S3 key…** in the **S3 key** row. In the dialog, set **Key ID** to the `keyID` (see 8. above) and **Secret access key** to the `applicationKey` (see 8. above). Keep the suggested **Name**, or enter your own, for example `backblaze` (lowercase letters, digits and dashes). Click **Save**.

10. Click the **Check connectivity** icon (a plug) in the title row at the top of the settings tab, to see if you can connect to the B2 bucket. Then click **Save changes** next to it.

11. Sync!

    ![](./s3_backblaze_b2-10-sync.png)

## Note

Remotely Save has no Bypass CORS setting. It sends its requests through Obsidian, so you do not need to set CORS rules on the bucket.
