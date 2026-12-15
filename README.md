# AWS Blockchain Node Runners app for Besu IBFT Private Networks

| Contributed by |
|:--------------------:|
| [@dmitridr](https://github.com/dmitridr), [@phuongnd11](https://github.com/phuongnd11), [@ishansohony](https://github.com/ishansohony), [@gap892003](https://github.com/gap892003), and others. |


This blueprint deploys a ready to use private blockchain network as a service accessible via PrivateLink. The service is running [Hyperledger Besu](https://github.com/hyperledger/besu/)'s implementation of IBFT consensus under the hood, on top of ECS/EC2. 

## Table of Contents
1. [Architecture & Features](#architecture-overview)
2. [Setup / Configuration](#configuration)
3. [Deployment](#build-and-deploy)
4. [Querying the Private Besu Network](#querying-the-private-besu-network)
   - [Dedicated RPC tier (optional)](#dedicated-rpc-tier-optional)
   - [Node recovery and data volumes](#node-recovery-and-data-volumes)
5. [Sample RPC request](#example-request-using-curl)
6. [Troubleshooting](#troubleshooting)
7. [Updating & Redeploying](#redeploying-and-softwarehardware-updates)
8. [Clean up](#clean-up)


## Architecture Overview


![BesuPrivateChain](./doc/assets/BesuPrivateBlockchainArchitecture.png)

High Level Features include: 
- Automated blockchain node recovery based on deep health check.
- Automated key management after initial setup.
- Deployment of software changes without downtime.

## Configuration

Before deployment, make sure to install needed dependencies and configure your setup, see the steps below.

### Clone this repository and install dependencies

```bash
   git clone https://github.com/aws-samples/besu-private-chain.git
   cd besu-private-chain
   npm install
```


### Configure your Setup.

First, create your own copy of `.env` file and edit it:
```bash
   # Make sure you are at the root of your besu-private-chain directory
   pwd
   cp ./.env-sample .env
```

The only required field to edit is your AWS account. The rest are populated with known working defaults.
For technical users, more detailed configurations are available in `lib/constants`, and `lib/genesis`. 

After you modify `.env`, make sure you run the following commmand to import the variables into your shell session:

```bash
source .env
```

### Upload a Hyperledger Besu Docker Image
As the node runner is configured to run in an isolated VPC with no internet access, it's up to you to provide the docker image of Besu you would like to use in Amazon Elastic Container Repository (ECR). The Besu version is pinned via `BESU_IMAGE_TAG` in your `.env` (default `26.11.3`, see `lib/constants/besu.ts`), so every validator runs the same release. Push the image to ECR under that same tag.

Ensure the $AWS_ACCOUNT_ID and $BESU_IMAGE_TAG variables are set in your .env file from the previous step, and execute the following steps to download the pinned besu docker image and upload it into your ECR.

   ```bash
   docker pull --platform linux/arm64 hyperledger/besu:$BESU_IMAGE_TAG
   docker tag hyperledger/besu:$BESU_IMAGE_TAG $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/besu:$BESU_IMAGE_TAG
   aws ecr get-login-password --region $AWS_REGION | docker login --username AWS --password-stdin $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com
   aws ecr create-repository --repository-name besu
   docker push $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/besu:$BESU_IMAGE_TAG
   ```

When specifying `--platform` make sure to use the platform corresponding to the instance type in your `.env`, e.g. `linux/arm64` for Graviton instances. 

## Build and Deploy

Deploying the private chain infrastructure to your AWS account is a two-phase deployment. This requires an initial infrastructure deployment followed by a deployment of validator EC2 instances. By default, the system deploys 4 validator nodes to ensure network resilience and consensus. 

Follow the steps in the sections below to get started.

### Deploy the validator fleet stack

Make sure you have downloaded the AWS CLI and loaded the proper credentials, environment or otherwise, into the shell you are using, corresponding to the AWS account you wish to deploy to. (If you have not loaded your IAM User's credentials, this can be done with the `aws configure` command.) 

Then run the following commands:

   ```bash
   export FIRST_DEPLOY=1
   npx tsc
   npx cdk bootstrap
   npx cdk deploy dev-noderunners-${USER}-PrivateChainValidatorFleet --require-approval never
   ```

This will deploy a bootstrap stack to your account, followed by a basic infrastructure stack including VPC and relevant VPC resources and security groups, followed by core blockchain infrastructure including auto scaling groups and an ECS service with 0 validators. This infrastructure will remain inactive until a second deployment is performed after the correct ECC keypairs are added, in the steps below.

### Validator Key-Pair Configuration

Currently, before or after deployment you will need to generate the keys and upload them to the right place within your deployed infrastructure. This can be done either automatically or manually.

#### Automated Keypair Generation

1. Install jq with the following command:
```bash
yum install jq
```

2. Run the script with the following command in the base directory to automatically use KMS to generate public and private keypairs:
```bash
./scripts/generate-keys.sh
```
 
Public keys will be auto set in `lib/constants/keys.ts`, and private keys will be automatically uploaded to secrets manager.

If you wish to proceed manually in order to upload your own keys that you generated securely using a different process, see the manual steps below, otherwise skip to the second deployment.

#### Manual Keypair Generation

   This can be done with the method if your choice, but for the purposes of demonstration it can be done with one KMS command as follows.
   ```bash
   aws kms generate-data-key-pair --key-pair-spec ECC_SECG_P256K1 --key-id alias/PrivateChainEbsVolumeEncryptionKey
   ```

   Repeat this command and make note of the results to generate an ECC key-pair for every validator. These will be used in the next steps.

##### Manually Upload ECC Private Keys 

   After the first cdk deploy command is run and finishes succesfully, go through and find the keys labeled `Shard-1-ValidatorSignKey-X` in your AWS account, then upload your ECC private keys as base 64 encoded secrets into those secrets.

   If you used KMS to generate the keypair, this would be the field `PrivateKeyPlaintext` in the `generate-data-key-pair` command's output.


##### Manually Set ECC Public Keys in Constants

   Set the ECC public keys in the file `lib/constants/keys.ts`. Make sure to set them in the order for which you set the private keys, ie Key-0 must be in position 0.

   If you used KMS to generate the keypair, this would be the field, `PublicKey` in the `generate-data-key-pair` command's output.

### Deploy Again

Now that the infra has been deployed and keys uploaded it's time to provision the validators, which will use the keys to create blocks.

   ```bash
   unset FIRST_DEPLOY
   npx tsc
   npx cdk deploy dev-noderunners-${USER}-PrivateChainValidatorFleet --require-approval never
   ```

The private chain should now be running, you should be able to validate blockheight via metrics: look for the
BesuPrivateChain namespace in your cloudwatch console.

## Querying the Private Besu Network

The Besu fleet deployed in this node runner is fronted by a Network Load Balancer (NLB) which backs a [PrivateLink](https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-share-your-services.html) that can be used by your AWS account and shared with other AWS accounts with the help of VPC endpoints.

In order to send transactions and other RPC calls to your private blockchain you will need to set up a VPC endpoint and point it to the PrivateLink created by the blueprint you have deployed.

To proceed, locate the VPC endpoint service created by your deployment. You can find this in the AWS Console by following these steps:

1. Navigate to the VPC Service
2. In the left sidebar, select "Endpoint services"
3. Select the endpoint service that was created when you deployed the CDK. 
4. Copy the "Service name" to your clipboard


The `Service name` should look similar to the following:

```
com.amazonaws.vpce.us-east-1.vpce-svc-052df869f68666fb9
```

Now, you will go to VPC endpoints in the console, and create a VPC endpoint in the VPC and account that you will want to access
the private blockchain from. 

1. Navigate to the VPC Service in the AWS Management Console. In the left sidebar, click on `Endpoints`, and select `Create endpoint`. 
2. Enter a Name tag for the endpoint (e.g., `Besu-RPC`).
3. Below `Type`, choose "Endpoint services that use NLBs and GWLBs"
4. Under `Service settings`, paste the copied `Service name` and click on "Verify service". 
5. Select the VPC from which you want to access the deployed Besu network.
6. In the "Subnets" section, choose the specific subnets within your VPC that require access to the blockchain. 
7. Under "Security groups", select a security group to control network access to the endpoint. (If you do not specify a security group, the default security group for the VPC is automatically associated.)
8. Select `Create Endpoint`.  

### Security Group Configuration

The security group attached to the VPC endpoint must allow inbound traffic on port 80 (HTTP) from your client resources. For access within the same VPC, create a security group with the following minimal inbound rule:

- Type: HTTP
- Protocol: TCP
- Port: 80
- Source: VPC CIDR (e.g., `10.0.0.0/16`)

Alternatively, if using the default VPC security group, ensure it allows inbound traffic from itself (self-referencing rule), which permits communication between resources in the same security group.  


* *Note, that if the AWS account from which you would like to send RPC requests to the blockchain is not the same account as the one that the private chain has been deployed to, there will be an additional [allowlisting permissions step](https://docs.aws.amazon.com/vpc/latest/privatelink/configure-endpoint-service.html#add-remove-permissions) that you need to take on the VPC endpoint service before creation of the VPC endpoint can succeed.*

After creating the VPC endpoint, ensure your security group settings allow traffic from your compute resources (e.g., EC2 instances) within the VPC to the endpoint. 



Take note of the endpoint's DNS name, which typically follows the format `*.vpce.amazonaws.com`. This DNS name will serve as the URL for your RPC requests, whether you're using libraries or curl commands to interact with your private blockchain. 

By using this endpoint, you maintain the security of your Besu network while enabling authorized access from within your VPC.

## Dedicated RPC tier (optional)

By default (`NUM_RPC_NODES=0`) the endpoint service's NLB load balances client RPC across the
validators, so the same nodes run consensus and serve every client request. Under heavy client load
that costs block production headroom, a burst of client connections can exhaust a validator's
connection limit, and consecutive reads can land on validators a block apart.

Set `NUM_RPC_NODES` to 2 or more to add a tier of non-signing Besu nodes that serve all client
traffic instead:

- **Same endpoint.** The VPC endpoint service and its NLB are unchanged; only the NLB's target group
  changes. Consumers' interface endpoints keep working. RPC nodes are also reachable on port 8545
  through the same endpoint.
- **Validators do consensus only.** They listen for RPC on `127.0.0.1` with `VALIDATOR_RPC_APIS`
  (default includes `IBFT` and `ADMIN`) for operator use over SSM, e.g. voting a validator in or out.
- **RPC nodes** run `ALLOWED_RPC_APIS`, hold no validator key and have no Secrets Manager access,
  peer with every validator, and are only routed to while `/readiness` passes (peered and within
  2 blocks of head). Each owns a persistent EBS volume (one slot per node in the `BesuRpcNodes<shard>`
  table), so a replaced node resumes instead of resyncing.
- **Recommended size:** 2 × `c7g.2xlarge` (configurable with `RPC_INSTANCE_TYPE`), about the
  cost of two more validators plus EBS.

**Enabling on a running network** is a normal deploy (`NUM_RPC_NODES=2`, then deploy the validator
fleet stack). CloudFormation brings up the RPC nodes and waits for them to sync, switches the
NLB's port-80 listener to the RPC target group, then updates the validator service in place to
leave the old target group (one validator at a time, with a readiness health check). The old
validator target group is deleted at the end. Validator instances are not replaced. (An endpoint
service can't drop an NLB while endpoints are connected, which is why the NLB itself stays.)

**Fresh deployments** with the tier enabled use the same two deploys as above: during
`FIRST_DEPLOY` the RPC ASG is kept at 0 like the validators.

**Disabling** (`NUM_RPC_NODES=0`) switches the listener back to a new validator target group and
rolls the validator service; RPC tier resources are deleted, except RPC EBS volumes (delete them
manually). Lowering `NUM_RPC_NODES` also leaves the removed slots' volumes in place, as does an RPC
node being re-homed to a different AZ (the hook logs the orphaned volume ID and tags it
`Orphaned=<date>`; see [Node recovery and data volumes](#node-recovery-and-data-volumes)).

## Node recovery and data volumes

Each validator (and RPC node) keeps its chain data on its own EBS volume, which the instance launch
hook creates and tracks per key. When an instance is replaced:

1. **Same AZ as the volume:** the replacement reattaches the existing volume and resumes from it.
2. **Different AZ** (the ASG places replacements to balance AZs): an EBS volume can't be attached
   across AZs, so the hook moves the key to the new AZ and creates a new volume there:
   - **From the node's latest snapshot** if one exists. The daily DLM snapshots are regional, so
     they can be restored in any AZ, and the node only syncs the blocks produced since the snapshot
     (at most about a day). Data loads from the snapshot in the background, so the node is slower
     for a while after it starts.
   - **Blank** otherwise, and the node syncs the whole chain from its peers.

   The old volume is left in place, tagged `Orphaned=<date>`, and its ID is logged. Delete it once
   the node is healthy.

Snapshots are matched to a node by the `Name`, `Role` and `Shard` tags and by a `Network` tag that
identifies the chain, so snapshots from an earlier network that reused the shard number are never
restored. Volumes created before the `Network` tag existed get it the next time their node
starts. If a restore fails (for example because the snapshot's KMS key was deleted), the hook falls
back to a blank volume. Set `RESTORE_FROM_SNAPSHOT=false` to always start re-homed nodes from a blank
volume.

Validator identity doesn't depend on the volume: each validator loads its key from Secrets Manager
on every boot.

## Example request using curl

Request: 

```bash
curl -H "Content-Type:text/html" -X POST -d '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id": 1}' http://vpce-0118de8e1d1f5be03-9raw1iaj.vpce-svc-0a174ea54498a1aa0.us-east-1.vpce.amazonaws.com
```
Response:

```bash
{"jsonrpc":"2.0","id":1,"result":"0x1150c"}
```

## Troubleshooting

If your request times out, it's likely due to a security group misconfiguration. Review the security group settings on the VPC endpoint and ensure the VPC endpoint is [properly configured](https://docs.aws.amazon.com/vpc/latest/privatelink/create-interface-endpoint.html) to respond to requests from your VPC and Availability Zone.

## Redeploying and Software/Hardware Updates

When changing the blueprint or a configuration, deploying can be done via :

   ```bash
   npx tsc
   npx cdk deploy dev-noderunners-${USER}-PrivateChainValidatorFleet --require-approval never
   ```

There is no need to deploy twice, as that is only necessary with the first deployment. 

Keep in mind that any changes to the ECS service will re-deploy the ECS service, which will take time.
Likewise, any changes to the EC2 AMI or EC2 configuration, will trigger a rolling update of the Auto Scaling Group, which will take time.

The cdk code has been built to handle both of these cases as seamlessly as possible, however both the rolling update and ECS deployments will take 10 minutes per validator to deploy. 

Deployment is one-at-a-time and so as long as 4 or more validators are set this can be done without downtime for block production in the blockchain.

### Stuck Deployment
If your stack deployment is stuck on the Auto Scaling Group step, this can be due to a signalling issue, try signaling the stack as follows, to continue:
```bash
aws cloudformation signal-resource --stack-name dev-noderunners-${USER}-PrivateChainValidatorFleet --logical-resource-id validatorasg123 --unique-id  abc --status SUCCESS
```

or to abandon the deployment:
```bash
aws cloudformation signal-resource --stack-name dev-noderunners-${USER}-PrivateChainValidatorFleet --logical-resource-id validatorasg123 --unique-id  abc --status FAILURE
```

It may be necessary to run this a number of times with different unique ids equal to the number of validators deployed, this should get the deployment moving again and either roll back or roll forward, bypassing any ASG changes.


## Clean up
To remove all resources deployed by this project and avoid ongoing charges, follow these steps:

1. Delete the VPC Endpoint:
   - You manually created this endpoint to access the private Besu network.
   - It's not automatically managed by the CDK stack, so it needs to be deleted separately.
   - Steps:
     - Go to the AWS Management Console
     - Navigate to VPC > Endpoints
     - Select the endpoint you manually created (this should have the most recent deployment time)
     - Click "Actions" > "Delete VPC endpoints"
     - Confirm the deletion


2. Destroy the deployed CDK stacks:
   - Open your terminal
   - Navigate to the project directory
   - Run the following command:
     ```
     cdk destroy --all
     ```
   - Confirm the destruction when prompted

3. Delete the nodes' data volumes:
   - Each validator (and RPC node) keeps its chain data on an EBS volume that the instance launch hook creates outside CloudFormation, so that a replacement instance can reattach it. `cdk destroy` therefore does not delete these volumes; they stay in the `available` state and keep incurring charges.
   - List them first (replace the region and shard ID with yours) and check they are the ones you expect:
     ```bash
     aws ec2 describe-volumes --region us-east-1 \
       --filters Name=tag:Project,Values=PrivateChain Name=tag:Shard,Values=1 Name=status,Values=available \
       --query 'Volumes[].[VolumeId,AvailabilityZone,Tags[?Key==`Name`]|[0].Value]' --output table
     ```
   - Then delete them:
     ```bash
     for v in $(aws ec2 describe-volumes --region us-east-1 \
         --filters Name=tag:Project,Values=PrivateChain Name=tag:Shard,Values=1 Name=status,Values=available \
         --query 'Volumes[].VolumeId' --output text); do
       aws ec2 delete-volume --region us-east-1 --volume-id "$v"
     done
     ```
   - While the network is running, volumes left behind by a re-home carry an `Orphaned` tag. Find them with `Name=tag-key,Values=Orphaned` instead of the `Shard` filter above.
   - Volumes created by versions of this project before the `Project`/`Shard` tags were added are untagged. You can find them in the console under EC2 > Volumes: 250 GiB, state `available`, encrypted with the KMS key described as "KMS Key for Private Chain EBS volume encryption".

4. Delete the data volume snapshots:
   - The stack's DLM policy snapshots the data volumes daily. Destroying the stack deletes the policy but not the snapshots it already took, and nothing expires them afterwards. They carry the same `Project`/`Shard` tags as the volumes:
     ```bash
     for s in $(aws ec2 describe-snapshots --region us-east-1 --owner-ids self \
         --filters Name=tag:Project,Values=PrivateChain Name=tag:Shard,Values=1 Name=tag:dlm:managed,Values=true \
         --query 'Snapshots[].SnapshotId' --output text); do
       aws ec2 delete-snapshot --region us-east-1 --snapshot-id "$s"
     done
     ```

5. Delete the VPC flow log group:
   - The common infrastructure stack keeps its VPC flow log group (`<stack name>-LogGroup...`) after `cdk destroy`. Delete it in the CloudWatch console under Log groups, or with `aws logs delete-log-group --log-group-name <name>`.

**Note:** Be cautious when deleting resources. Make sure you don't need any of the data before proceeding with the cleanup. Deleting a data volume deletes that node's chain data (validator keys are not stored on the volumes).
