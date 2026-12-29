# MinIO

## Links

<https://min.io/>

## Steps

1. Configure your minio instance and get an account.
2. Create an Access Key (during the creation, you will also get the auto-generated secret key).
   ![](./minio_access_key.png)
3. Check or set the region.
   ![](./minio_region.png)
4. Create a bucket.
   ![](./minio_create_bucket.png)
5. In the Remotely Save settings, in the **S3 connection** section:

   - Set **Endpoint** to the address of your MinIO instance.
   - Set **Region** to the region from step 3.
   - Set **Bucket name** to the bucket from step 4.
   - Click **Add S3 key…** in the **S3 key** row. In the dialog, set **Key ID** to the access key and **Secret access key** to the secret key from step 2. Keep the suggested **Name**, or enter your own (lowercase letters, digits and dashes). Click **Save**.

   **Usually minio instances may need "S3 URL style"="Path style".** This setting is in the **Advanced** section, in the group **S3 request options**. Its default is "Virtual-hosted style".

6. Click the **Check connectivity** icon (a plug) in the title row at the top of the settings tab, and **Save changes** next to it.
7. Sync!
   ![](./minio_sync_success.png)

Remotely Save has no Bypass CORS setting. It sends its requests through Obsidian, so you do not need to set CORS rules on the bucket.

## Ports In Address

Just type in the full address with `http(s)://` and `:port` in the **Endpoint** setting, for example `http://192.168.31.198:9000`.

It's verified that everything is ok.
