package status

import "k8s.io/apimachinery/pkg/runtime/schema"

func resourceFor(kind string) string {
	switch kind {
	case "Cluster":
		return "clusters"
	case "Redis":
		return "redis"
	case "RedisReplication":
		return "redisreplications"
	case "Tenant":
		return "tenants"
	case "ExternalSecret":
		return "externalsecrets"
	}
	return ""
}

func listKindsFor() map[schema.GroupVersionResource]string {
	return map[schema.GroupVersionResource]string{
		{Group: "postgresql.cnpg.io", Version: "v1", Resource: "clusters"}:                       "ClusterList",
		{Group: "redis.redis.opstreelabs.in", Version: "v1beta2", Resource: "redis"}:             "RedisList",
		{Group: "redis.redis.opstreelabs.in", Version: "v1beta2", Resource: "redisreplications"}: "RedisReplicationList",
		{Group: "minio.min.io", Version: "v2", Resource: "tenants"}:                              "TenantList",
		externalSecretsGVR: "ExternalSecretList",
		RolloutsGVR:        "RolloutList",
	}
}
