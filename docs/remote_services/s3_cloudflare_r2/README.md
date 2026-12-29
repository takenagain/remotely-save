# Cloudflare R2

## Links

<https://www.cloudflare.com/developer-platform/r2/>

## Steps

1. **Be aware that it may cost you money.**
2. Create a Cloudflare account and enable R2 feature. **Credit card info might be required by Cloudflare**, though Cloudflare provides generous free tier and zero egress fee.
3. Create a bucket.
   ![](./s3_cloudflare_r2_create_bucket.png)
4. Create an Access Key with "Object Read & Write" permission, and add specify to your created bucket. During the creation, you will also get the auto-generated secret key, and the endpoint address.
   ![](./s3_cloudflare_r2_create_api_token.png)
5. In the Remotely Save settings, in the **S3 connection** section:

   - Set **Endpoint** to the endpoint address from step 4.
   - **Region** is filled in as `auto`. That is the region of every R2 bucket.
   - Set **Bucket name** to your bucket.
   - Click **Add S3 key…** in the **S3 key** row. In the dialog, set **Key ID** to the access key and **Secret access key** to the secret key from step 4. Keep the suggested **Name**, or enter your own (lowercase letters, digits and dashes). Click **Save**.

   Then click the **Check connectivity** icon (a plug) in the title row at the top of the settings tab, and **Save changes** next to it.

6. Sync!

## If The Connectivity Check Fails

The check lists the objects in the bucket. If it fails and the values are correct, check that the **Endpoint** does not contain the bucket name. The plugin shows a hint for this case.
